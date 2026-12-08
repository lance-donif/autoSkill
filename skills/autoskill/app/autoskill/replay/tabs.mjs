// Stable recording tab ids, shared by both engines and standalone exports.

const SENSITIVE_QUERY = /token|secret|password|passwd|authorization|api.?key|credential|session|signature|^(code|key|ticket|state)$/i;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Tabs {
  static destination(url) {
    const parsed = new URL(url);
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!SENSITIVE_QUERY.test(k)) params.append(k, v);
    }
    const query = params.toString();
    const host = parsed.host;
    return `${parsed.protocol}//${host}${parsed.pathname}${query ? `?${query}` : ''}`;
  }

  constructor(handles, activate, create, close, url, ready, current) {
    this.handles = handles;
    this.activate = activate;
    this.create = create;
    this.close = close;
    this.url = url;
    this.ready = ready;
    this.known = { t1: current };
    this.current = current;
  }

  async select(tab, timeout) {
    const handle = this.known[tab];
    const live = await this.handles();
    if (!handle || !live.includes(handle)) {
      throw new Error(`标签页不存在或已关闭：${tab}`);
    }
    await this.activate(handle);
    this.current = handle;
    await this.ready(handle, timeout);
    return handle;
  }

  async action(step, timeout) {
    const op = step.action;
    const tab = step.tab;
    if (op === 'tab_new') {
      if (Object.hasOwn(this.known, tab)) {
        throw new Error(`标签页编号不能重复使用：${tab}`);
      }
      this.known[tab] = await this.create(step.url);
      return this.select(tab, timeout);
    }
    if (op === 'tab_close') {
      const handle = this.known[tab];
      const live = await this.handles();
      if (!handle || !live.includes(handle)) {
        throw new Error(`标签页不存在或已关闭：${tab}`);
      }
      if (step.active === tab || live.length <= 1) {
        throw new Error('不能关闭最后一个标签页；请结束或取消录制');
      }
      await this.close(handle);
      return this.select(step.active, timeout);
    }
    if (op === 'tab_switch') {
      return this.select(tab, timeout);
    }
    return this.current;
  }

  async sync(change, timeout) {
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

      for (const item of [...pending]) {
        const matches = [];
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
        let handle = null;
        if (matches.length === 1) {
          handle = matches[0];
        } else if (unknown.length === 1 && pending.length === 1) {
          handle = unknown[0];
        } else {
          continue;
        }
        if (Object.hasOwn(this.known, item.id)) {
          throw new Error(`标签页编号不能重复使用：${item.id}`);
        }
        this.known[item.id] = handle;
        pending.splice(pending.indexOf(item), 1);
        unknown.splice(unknown.indexOf(handle), 1);
      }

      const gone = closed.every((tab) => !live.includes(this.known[tab]));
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

export async function playwrightTabs(page) {
  const context = page.context();
  for (const other of context.pages()) {
    if (other !== page) {
      await other.close();
    }
  }

  async function create(url) {
    const child = await context.newPage();
    await child.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    return child;
  }

  async function ready(handle, timeout) {
    if (handle === null) {
      await sleepMs(timeout * 1000);
    } else {
      await handle.waitForLoadState('domcontentloaded', { timeout: timeout * 1000 });
    }
  }

  return new Tabs(
    () => context.pages(),
    (h) => h.bringToFront(),
    create,
    (h) => h.close(),
    (h) => h.url(),
    ready,
    page,
  );
}

export const playwright_tabs = playwrightTabs;
