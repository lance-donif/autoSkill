// Keep one Playwright CDP attachment for a whole navigation goal. Browser refs never leave this call.
import { classifyActionSafety } from '../exploration/safety.mjs';
import { recordExplorationTransition } from '../exploration/transition.mjs';
import { DOM_JS } from './context.mjs';

const selectedNode = new Function('el', 'return (' + DOM_JS + ')(el.ownerDocument).describe(el)');
const navigation = 'a[href],button,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,textarea,[role="textbox"],select';

function checkExplorationSafety(target, origin, options) {
  const safety = options?.safety;
  if (!safety) return null;
  const safetyConfig = safety === true ? { mode: 'passive' } : safety;
  if (safetyConfig.enabled === false) return null;
  const decision = classifyActionSafety(
    { name: target.name, role: target.role, href: target.href },
    { origin, ...safetyConfig },
  );
  if (decision.allowed) return null;
  options.onBlocked?.(decision);
  if (Array.isArray(options.transitions)) {
    recordExplorationTransition(options.transitions, {
      fromUrl: options.currentUrl || '',
      toUrl: target.href || options.currentUrl || '',
      trigger: { name: target.name, role: target.role, href: target.href },
      blocked: true,
      reason: decision.reason,
    });
  }
  return decision;
}

export function navigationCommands(page, save, cancelled = () => false, options = {}) {
  const origin = new URL(page.url()).origin;
  let targets = [];
  const release = async () => {
    await Promise.allSettled(targets.map(item => item.node.dispose()));
    targets = [];
  };
  async function snapshot() {
    await release();
    const nodes = await page.$$(navigation);
    const lines = [];
    try {
      const rows = await page.evaluate(list => list.map(el => {
        if (!el.isConnected || !el.getClientRects().length || el.matches(':disabled,[aria-disabled=true]') ||
          getComputedStyle(el).visibility !== 'visible' || el.closest('[inert],[aria-hidden=true]')) return null;
        const link = el.closest('a[href]');
        if (link && (link.origin !== location.origin || link.download || link.target && link.target !== '_self')) return null;
        if (el.form && /submit|reset|image/.test(el.type)) return null;
        const role = el.getAttribute('role') || (link ? 'link' : el.tagName === 'BUTTON' ? 'button' : 'textbox');
        const name = (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 100);
        return name ? { name, role, href: link?.href || '' } : null;
      }), nodes);
      for (const [i, item] of rows.entries()) {
        if (!item) continue;
        targets.push({ ...item, node: nodes[i] });
        lines.push('- ' + item.role + ' ' + JSON.stringify(item.name) + ' [ref=e' + targets.length + ']');
      }
      const headings = await page.locator('h1,h2,[role=heading]').allInnerTexts();
      lines.push(...headings.slice(0, 15).map(t => '- StaticText ' + JSON.stringify(t.slice(0, 120))));
      return { data: { snapshot: lines.join('\n'), origin } };
    } finally {
      const used = new Set(targets.map(t => t.node));
      await Promise.allSettled(nodes.filter(n => !used.has(n)).map(n => n.dispose()));
    }
  }
  const exec = async ([op, ref]) => {
    if (cancelled()) throw new Error('自动导航已取消');
    if (new URL(page.url()).origin !== origin) throw new Error('页面已离开当前站点，停止自动导航');
    if (op === 'snapshot') return snapshot();
    const target = targets[Number(/^@e(\d+)$/.exec(ref)?.[1]) - 1];
    if (op !== 'click' || !target) throw new Error('页面目标已失效');
    const start = page.url();
    const blocked = checkExplorationSafety(target, origin, { ...options, currentUrl: start });
    if (blocked) throw new Error(blocked.reason);
    const info = await target.node.evaluate(selectedNode);
    const unchanged = await target.node.evaluate((el, name) =>
      (el.getAttribute('aria-label') || el.innerText || el.placeholder || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 100) === name, target.name);
    if (!unchanged || !info.locators.length || info.href !== target.href) throw new Error('目标已变化，请重新定位');
    await target.node.click({ timeout: 5000 });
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
      recordExplorationTransition(options.transitions, transitionEvent);
    }
    options.onTransition?.(transitionEvent);
    return { ok: true };
  };
  return { exec, release };
}
