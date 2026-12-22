// Keep one Playwright CDP attachment for a whole navigation goal. Browser refs never leave this call.
import { sameOriginOrHttpsUpgrade } from '../core/url.mts';
import { classifyActionSafety } from '../exploration/safety.mts';
import { recordExplorationTransition } from '../exploration/transition.mts';
import { DOM_JS } from './context.mts';

interface ElementInfo {
  locators: readonly unknown[];
  href: string;
}

interface NavDomNode {
  isConnected?: boolean;
  form?: unknown;
  type?: string;
  tagName: string;
  href?: string;
  download?: boolean;
  target?: string;
  placeholder?: string;
  title?: string;
  textContent: string | null;
  ownerDocument: {
    getElementById: (id: string) => { textContent: string | null } | null;
  };
  parentElement: NavDomNode | null;
  children: ArrayLike<NavDomNode>;
  getClientRects: () => ArrayLike<unknown>;
  matches: (selector: string) => boolean;
  closest: (selector: string) => NavDomNode | null;
  getAttribute: (name: string) => string | null;
  querySelector: (selector: string) => NavDomNode | null;
  querySelectorAll: (selector: string) => ArrayLike<NavDomNode>;
  contains: (other: NavDomNode) => boolean;
  cloneNode: (deep: boolean) => NavDomNode;
  remove: () => void;
}

interface NavElementHandle {
  dispose: () => Promise<void>;
  evaluate: <T, A = undefined>(fn: (el: NavDomNode, arg: A) => T, arg?: A) => Promise<T>;
  click: (options?: { timeout?: number }) => Promise<void>;
}

interface NavPage {
  url: () => string;
  $$: (selector: string) => Promise<NavElementHandle[]>;
  evaluate: <T, A>(fn: (arg: A) => T, arg: A) => Promise<T>;
  locator: (selector: string) => { allInnerTexts: () => Promise<string[]> };
}

interface NavSnapshotItem {
  name: string;
  role: string;
  href: string;
  ctx: string;
  region: string;
  inDialog: boolean;
}

interface NavTarget extends NavSnapshotItem {
  node: NavElementHandle;
}

interface SafetyDecision {
  allowed: boolean;
  reason?: string;
  [key: string]: unknown;
}

interface NavOptions {
  safety?: boolean | Record<string, unknown>;
  onBlocked?: (decision: SafetyDecision) => void;
  transitions?: Record<string, unknown>[];
  currentUrl?: string;
  timeoutMs?: number;
  timeoutSeconds?: number;
  timeout_seconds?: number;
  config?: { timeout_seconds?: number };
  onTransition?: (event: Record<string, unknown>) => void;
}

const selectedNode = new Function('el', 'return (' + DOM_JS + ')(el.ownerDocument).describe(el)') as (el: NavDomNode) => ElementInfo;
const navigation = 'a[href],button,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,textarea,[role="textbox"],select';

export { sameOriginOrHttpsUpgrade };

function checkExplorationSafety(target: NavSnapshotItem, origin: string, options?: NavOptions): SafetyDecision | null {
  const safety = options?.safety;
  if (!safety) return null;
  const safetyConfig: Record<string, unknown> = safety === true ? { mode: 'passive' } : safety;
  if (safetyConfig.enabled === false) return null;
  const decision = classifyActionSafety(
    { name: target.name, role: target.role, href: target.href },
    { origin, ...safetyConfig },
  ) as unknown as SafetyDecision;
  if (decision.allowed) return null;
  options.onBlocked?.(decision);
  if (Array.isArray(options.transitions)) {
    recordExplorationTransition(
      options.transitions as unknown as Parameters<typeof recordExplorationTransition>[0],
      {
      fromUrl: options.currentUrl || '',
      toUrl: target.href || options.currentUrl || '',
      trigger: { name: target.name, role: target.role, href: target.href },
      blocked: true,
      reason: decision.reason,
    });
  }
  return decision;
}

export function navigationCommands(
  page: NavPage,
  save: (step: Record<string, unknown>, start: string, end: string, isWrite: boolean) => Promise<void>,
  cancelled: () => boolean = () => false,
  options: NavOptions = {},
) {
  const origin = new URL(page.url()).origin;
  const configuredTimeoutMs = Number(options.timeoutMs)
    || (Number(options.timeoutSeconds ?? options.timeout_seconds ?? options.config?.timeout_seconds) > 0
      ? Math.round(Number(options.timeoutSeconds ?? options.timeout_seconds ?? options.config?.timeout_seconds) * 1000)
      : 0);
  const clickTimeoutMs = configuredTimeoutMs > 0 ? configuredTimeoutMs : 20000;
  let targets: NavTarget[] = [];
  const release = async (): Promise<void> => {
    await Promise.allSettled(targets.map((item) => item.node.dispose()));
    targets = [];
  };
  async function snapshot(): Promise<{ data: { snapshot: string; origin: string } }> {
    await release();
    const nodes = await page.$$(navigation);
    const lines: string[] = [];
    try {
      const rows = await page.evaluate(([list, baseOrigin]: [NavDomNode[], string]) => {
        const g = globalThis as unknown as {
          getComputedStyle: (el: NavDomNode) => { visibility: string };
          location: { origin: string };
        };
        const sameOriginOrUpgrade = (candUrl: string, expectedOrigin: string): boolean => {
          try {
            const c = new URL(candUrl);
            const e = new URL(expectedOrigin);
            if (c.origin === e.origin) return true;
            return e.protocol === 'http:' && !e.port && c.protocol === 'https:' && !c.port && c.hostname === e.hostname;
          } catch {
            return false;
          }
        };
        const CELL_SEL = 'td, th, [role="cell"], [role="gridcell"], [role="rowheader"]';
        const DIALOG_SEL = 'dialog, [role="dialog"], [aria-modal="true"]';
        const REGION_SEL = 'dialog, [role="dialog"], [aria-modal="true"], nav, [role="navigation"], section, [role="region"]';
        const ACTION_SEL = 'button, a[href], [role="button"], [role="link"], [role="menuitem"], input, select, textarea';
        const cleanMeta = (raw: unknown, max: number): string => String(raw || '')
          .replace(/[\uE000-\uF8FF]/g, '')
          .replace(/[\r\n\t"'`[\]\\]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, max);
        const labelOfContainer = (box: NavDomNode | null): string => {
          if (!box) return '';
          const ariaLabel = cleanMeta(box.getAttribute('aria-label'), 24);
          if (ariaLabel) return ariaLabel;
          const labelledBy = (box.getAttribute('aria-labelledby') || '').trim();
          if (labelledBy) {
            const doc = box.ownerDocument;
            const joined = labelledBy.split(/\s+/).map((id) => doc.getElementById(id)?.textContent || '').join(' ');
            const resolved = cleanMeta(joined, 24);
            if (resolved) return resolved;
          }
          const heading = box.querySelector('h1, h2, h3, h4, [role="heading"]');
          return cleanMeta(heading?.textContent || '', 24);
        };
        const extractRowCtx = (el: NavDomNode, buttonName: string): string => {
          const row = el.closest('tr, [role="row"]');
          if (!row) return '';
          let cells = Array.from(row.children).filter((c) => c.matches(CELL_SEL));
          if (!cells.length) {
            cells = Array.from(row.querySelectorAll(CELL_SEL)).filter((c) =>
              c.closest('tr, [role="row"]') === row && !c.parentElement?.closest(CELL_SEL));
          }
          const cleanBtn = cleanMeta(buttonName, 100);
          const picked: string[] = [];
          for (const cell of cells) {
            const rawText = cleanMeta(cell.textContent || '', 100);
            if (!rawText) continue;
            if (cell.contains(el)) {
              if (rawText === cleanBtn) continue;
              const clone = cell.cloneNode(true);
              for (const act of Array.from(clone.querySelectorAll(ACTION_SEL))) {
                act.remove();
              }
              if (!cleanMeta(clone.textContent || '', 20)) continue;
            }
            const cellVal = rawText.slice(0, 20).trim();
            if (!cellVal) continue;
            picked.push(cellVal);
            if (picked.length >= 3) break;
          }
          let out = '';
          for (const val of picked) {
            const next = out ? `${out} / ${val}` : val;
            if (next.length <= 50) {
              out = next;
            } else {
              const remain = 50 - (out ? out.length + 3 : 0);
              if (remain >= 2) out = out ? `${out} / ${val.slice(0, remain).trim()}` : val.slice(0, 50).trim();
              break;
            }
          }
          return out;
        };
        return list.map((el): NavSnapshotItem | null => {
          if (typeof el?.closest !== 'function' || !el.isConnected || !el.getClientRects().length || el.matches(':disabled,[aria-disabled=true]') ||
            g.getComputedStyle(el).visibility !== 'visible' || el.closest('[inert],[aria-hidden=true]')) {
            return null;
          }
          const link = el.closest('a[href]');
          const linkHref = link?.href || '';
          const linkAllowed = !link || sameOriginOrUpgrade(linkHref, g.location.origin) || sameOriginOrUpgrade(linkHref, baseOrigin);
          if (link && (!linkAllowed || link.download || (link.target && link.target !== '_self'))) return null;
          if (el.form && /submit|reset|image/.test(el.type || '')) return null;
          const role = el.getAttribute('role') || (link ? 'link' : el.tagName === 'BUTTON' ? 'button' : 'textbox');
          const name = (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 100);
          if (!name) return null;
          const ctx = extractRowCtx(el, name);
          const dialogEl = el.closest(DIALOG_SEL);
          const regionEl = el.closest(REGION_SEL);
          const inDialog = Boolean(dialogEl);
          const region = labelOfContainer(regionEl) || (dialogEl !== regionEl ? labelOfContainer(dialogEl) : '');
          return { name, role, href: linkHref, ctx, region, inDialog };
        });
      }, [nodes as unknown as NavDomNode[], origin]);
      for (const [i, item] of rows.entries()) {
        const node = nodes[i];
        if (!item || !node) continue;
        targets.push({ ...item, node });
        let line = '- ' + item.role + ' ' + JSON.stringify(item.name) + ' [ref=e' + targets.length + ']';
        if (item.ctx) line += ' [ctx=' + JSON.stringify(item.ctx) + ']';
        if (item.region) line += ' [region=' + JSON.stringify(item.region) + ']';
        if (item.inDialog) line += ' [dialog=true]';
        lines.push(line);
      }
      const headings = await page.locator('h1,h2,[role=heading]').allInnerTexts();
      lines.push(...headings.slice(0, 15).map((t) => '- StaticText ' + JSON.stringify(t.slice(0, 120))));
      return { data: { snapshot: lines.join('\n'), origin } };
    } finally {
      const used = new Set(targets.map((t) => t.node));
      await Promise.allSettled(nodes.filter((n) => !used.has(n)).map((n) => n.dispose()));
    }
  }
  const exec = async ([op, ref]: readonly string[]) => {
    if (cancelled()) throw new Error('自动导航已取消');
    if (!sameOriginOrHttpsUpgrade(page.url(), origin)) throw new Error('页面已离开当前站点，停止自动导航');
    if (op === 'snapshot') return snapshot();
    const matchIdx = ref ? Number(/^@e(\d+)$/.exec(ref)?.[1]) - 1 : -1;
    const target = targets[matchIdx];
    if (op !== 'click' || !target) throw new Error('页面目标已失效');
    const start = page.url();
    const blocked = checkExplorationSafety(target, origin, { ...options, currentUrl: start });
    if (blocked) throw new Error(blocked.reason || '操作被安全策略拦截');
    const info = await target.node.evaluate(selectedNode);
    const unchanged = await target.node.evaluate((el, name: string) =>
      (el.getAttribute('aria-label') || el.textContent || el.placeholder || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 100) === name, target.name);
    if (!unchanged || !info.locators.length || info.href !== target.href) throw new Error('目标已变化，请重新定位');
    await target.node.click({ timeout: clickTimeoutMs });
    const end = page.url();
    await save({ action: 'click', locators: info.locators }, start, end, !info.href);
    const transitionEvent = {
      fromUrl: start,
      toUrl: end,
      trigger: { name: target.name, role: target.role, href: target.href, ref },
      locators: info.locators,
      isWrite: !info.href,
    };
    if (Array.isArray(options.transitions)) {
      recordExplorationTransition(
        options.transitions as unknown as Parameters<typeof recordExplorationTransition>[0],
        transitionEvent,
      );
    }
    options.onTransition?.(transitionEvent);
    return { ok: true };
  };
  return { exec, release };
}
