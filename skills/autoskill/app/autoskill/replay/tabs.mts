// Stable recording tab ids, shared by both engines and standalone exports.

import { sleepMs } from '../core/async.mts';

const SENSITIVE_QUERY = /token|secret|password|passwd|authorization|api.?key|credential|session|signature|^(code|key|ticket|state)$/i;

interface TabStep {
  action?: string;
  tab: string;
  url?: string;
  active?: string;
}

interface TabOpenedItem {
  id: string;
  url?: string;
}

interface TabChange {
  opened?: TabOpenedItem[];
  closed?: string[];
  active: string;
}

interface PlaywrightPageLike {
  context: () => {
    pages: () => PlaywrightPageLike[];
    newPage: () => Promise<PlaywrightPageLike>;
  };
  goto: (url: string, options: { waitUntil: string; timeout: number }) => Promise<unknown>;
  waitForLoadState: (state: string, options: { timeout: number }) => Promise<unknown>;
  bringToFront: () => Promise<unknown>;
  close: () => Promise<unknown>;
  url: () => string;
}

export class Tabs<T = unknown> {
  handles: () => Promise<T[]>;
  activate: (handle: T) => Promise<unknown>;
  create: (url: string) => Promise<T>;
  close: (handle: T) => Promise<unknown>;
  url: (handle: T) => Promise<string>;
  ready: (handle: T | null, timeout: number) => Promise<unknown>;
  known: Record<string, T>;
  current: T;

  static destination(url: string): string {
    const parsed = new URL(url);
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!SENSITIVE_QUERY.test(k)) params.append(k, v);
    }
    const query = params.toString();
    const host = parsed.host;
    return `${parsed.protocol}//${host}${parsed.pathname}${query ? `?${query}` : ''}`;
  }

  constructor(
    handles: () => Promise<T[]>,
    activate: (handle: T) => Promise<unknown>,
    create: (url: string) => Promise<T>,
    close: (handle: T) => Promise<unknown>,
    url: (handle: T) => Promise<string>,
    ready: (handle: T | null, timeout: number) => Promise<unknown>,
    current: T,
  ) {
    this.handles = handles;
    this.activate = activate;
    this.create = create;
    this.close = close;
    this.url = url;
    this.ready = ready;
    this.known = { t1: current };
    this.current = current;
  }

  async select(tab: string, timeout: number): Promise<T> {
    const handle = this.known[tab];
    const live = await this.handles();
    if (handle === undefined || !live.includes(handle)) {
      throw new Error(`标签页不存在或已关闭：${tab}`);
    }
    await this.activate(handle);
    this.current = handle;
    await this.ready(handle, timeout);
    return handle;
  }

  async action(step: TabStep, timeout: number): Promise<T> {
    const op = step.action;
    const tab = step.tab;
    if (op === 'tab_new') {
      if (Object.hasOwn(this.known, tab)) {
        throw new Error(`标签页编号不能重复使用：${tab}`);
      }
      this.known[tab] = await this.create(step.url ?? '');
      return this.select(tab, timeout);
    }
    if (op === 'tab_close') {
      const handle = this.known[tab];
      const live = await this.handles();
      if (handle === undefined || !live.includes(handle)) {
        throw new Error(`标签页不存在或已关闭：${tab}`);
      }
      if (step.active === tab || live.length <= 1) {
        throw new Error('不能关闭最后一个标签页；请结束或取消录制');
      }
      await this.close(handle);
      return this.select(step.active ?? '', timeout);
    }
    if (op === 'tab_switch') {
      return this.select(tab, timeout);
    }
    return this.current;
  }

  async sync(change: TabChange | null | undefined, timeout: number): Promise<T> {
    if (!change) return this.current;
    const deadline = performance.now() + timeout * 1000;
    const pending = [...(change.opened ?? [])];
    const closed = change.closed ?? [];
    if (closed.some((tab) => !Object.hasOwn(this.known, tab))) {
      throw new Error('要关闭的标签页从未打开');
    }

    while (true) {
      const live = await this.handles();
      const knownValues = new Set(Object.values(this.known));
      const unknown = live.filter((h) => !knownValues.has(h));

      for (const item of Array.from(pending)) {
        const matches: T[] = [];
        for (const h of unknown) {
          if (!item.url) continue;
          const hUrl = await this.url(h);
          if (!hUrl) continue;
          try {
            if (Tabs.destination(hUrl) === Tabs.destination(item.url)) {
              matches.push(h);
            }
          } catch {
            // Skip transient unparseable tab URLs while navigation is initializing.
          }
        }
        let handle: T | undefined;
        if (matches.length === 1) {
          handle = matches[0];
        } else if (unknown.length === 1 && pending.length === 1) {
          handle = unknown[0];
        } else {
          continue;
        }
        if (handle === undefined) continue;
        if (Object.hasOwn(this.known, item.id)) {
          throw new Error(`标签页编号不能重复使用：${item.id}`);
        }
        this.known[item.id] = handle;
        pending.splice(pending.indexOf(item), 1);
        unknown.splice(unknown.indexOf(handle), 1);
      }

      const gone = closed.every((tab) => {
        const knownHandle = this.known[tab];
        return knownHandle === undefined || !live.includes(knownHandle);
      });
      if (!pending.length && gone) {
        const remainingSec = Math.max(0.1, (deadline - performance.now()) / 1000);
        return this.select(change.active, remainingSec);
      }
      if (performance.now() >= deadline) {
        const err = new Error('等待新标签页打开或关闭超时；没有切到其他页面代替');
        err.name = 'TimeoutError';
        throw err;
      }
      await this.ready(null, 0.05);
    }
  }
}

export async function playwrightTabs(page: PlaywrightPageLike): Promise<Tabs<PlaywrightPageLike>> {
  const context = page.context();
  for (const other of context.pages()) {
    if (other !== page) {
      await other.close();
    }
  }

  async function create(url: string): Promise<PlaywrightPageLike> {
    const child = await context.newPage();
    await child.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    return child;
  }

  async function ready(handle: PlaywrightPageLike | null, timeout: number): Promise<void> {
    if (handle === null) {
      await sleepMs(timeout * 1000);
    } else {
      await handle.waitForLoadState('domcontentloaded', { timeout: timeout * 1000 });
    }
  }

  return new Tabs<PlaywrightPageLike>(
    async () => context.pages(),
    (h) => h.bringToFront(),
    create,
    (h) => h.close(),
    (h) => Promise.resolve(h.url()),
    ready,
    page,
  );
}

