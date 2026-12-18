// Maintain a per-project registry of observed real data-testid attributes and interactive DOM controls from live snapshots.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonStrict } from './files.mjs';
import { ingestDiscovery } from './inventory/index.mjs';
import { workspace } from './paths.mjs';
import { warn as logWarn } from './runtime-log.mjs';
import { sessionId } from './task-context.mjs';

const SAFE_PROJECT_ID = /[^A-Za-z0-9._-]/g;
const GLOBAL_CHROME_MIN_ROUTES = 4;
const GLOBAL_NAV_CONTAINER_RE = /(?:^|[\s>#._/-])(?:aside|nav|navigation|menubar|global[-_]?nav|global[-_]?menu|global[-_]?sidebar|global[-_]?header|app[-_]?sidebar|app[-_]?sider|layout[-_]?sider|ant-layout-sider|el-aside|side[-_]?nav|top[-_]?nav)(?:$|[\s>#._/[-])/i;

export const INTERACTIVE_ROLES = new Set([
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'option',
]);

export const COLLECT_TESTIDS_JS = `JSON.stringify((() => {
  const testids = [...new Set(Array.from(document.querySelectorAll('[data-testid]')).map((el) => String(el.getAttribute('data-testid') || '').trim()).filter(Boolean))];
  const navSel = 'nav, aside, [role="navigation"], [role="menubar"], .ant-layout-sider, .el-aside, .global-sider';
  const dlgSel = '[role="dialog"], [aria-modal="true"], dialog, .ant-modal, .ant-drawer, .el-dialog, .el-drawer';
  const ctrlSel = 'a[href], button, input, select, textarea, [role="button"], [role="menuitem"], [role="tab"], [role="link"]';
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const nameOf = (el) => norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.getAttribute('title'));
  const navNames = new Set();
  const mainNames = new Set();
  const sameOriginLinks = [];
  const seenLinks = new Set();
  const origin = location.origin;
  for (const el of document.querySelectorAll('a[href], area[href], iframe[src], frame[src], [lay-href], [data-href], [data-url]')) {
    const raw = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('lay-href') || el.getAttribute('data-href') || el.getAttribute('data-url') || '';
    if (!raw) continue;
    try {
      const u = new URL(raw, location.href);
      if (u.origin === origin && /^https?:$/i.test(u.protocol)) {
        const hashRoute = /^#!?\\/[^#\\s]*$/.test(u.hash || '') ? u.hash : '';
        const full = u.origin + u.pathname + u.search + hashRoute;
        if (!seenLinks.has(full)) {
          seenLinks.add(full);
          sameOriginLinks.push(full);
        }
      }
    } catch { /* ignore invalid URL */ }
  }
  for (const el of document.querySelectorAll(ctrlSel)) {
    if (el.getClientRects().length === 0) continue;
    const nm = nameOf(el);
    if (!nm) continue;
    const inNav = Boolean(!el.closest(dlgSel) && el.closest(navSel));
    if (inNav) navNames.add(nm);
    else mainNames.add(nm);
  }
  const global_nav_names = [...navNames].filter((nm) => !mainNames.has(nm));
  return { testids, global_nav_names, same_origin_links: sameOriginLinks };
})())`;

export function parseObservedEvalResult(raw) {
  let parsed = raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  if (Array.isArray(parsed)) {
    return { testids: parsed, globalNavNames: new Set(), sameOriginLinks: [] };
  }
  if (parsed && typeof parsed === 'object') {
    return {
      testids: Array.isArray(parsed.testids) ? parsed.testids : [],
      globalNavNames: new Set(Array.isArray(parsed.global_nav_names) ? parsed.global_nav_names : []),
      sameOriginLinks: Array.isArray(parsed.same_origin_links) ? parsed.same_origin_links : [],
    };
  }
  return { testids: [], globalNavNames: new Set(), sameOriginLinks: [] };
}

export function tagGlobalNavRefs(refs, globalNavNames) {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs) || !globalNavNames || globalNavNames.size === 0) {
    return refs;
  }
  const out = {};
  for (const [k, item] of Object.entries(refs)) {
    if (item && typeof item === 'object' && globalNavNames.has(String(item.name || '').trim())) {
      out[k] = { ...item, in_global_nav: true };
    } else {
      out[k] = item;
    }
  }
  return out;
}

export function routeKey(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '/';
  try {
    const parsed = new URL(text);
    const rawHash = parsed.hash && parsed.hash !== '#' ? parsed.hash.split('?')[0] : '';
    return `${parsed.pathname || '/'}${rawHash}`;
  } catch {
    const stripped = text.split('?')[0].trim();
    return stripped || '/';
  }
}

function registryFile(projectId, root = workspace()) {
  const safe = String(projectId || '').replace(SAFE_PROJECT_ID, '_');
  return join(root, '.local', 'observed-testids', `${safe || 'default'}.json`);
}

function normalizeSessionRoutes(rawSessionRoutes) {
  if (!rawSessionRoutes || typeof rawSessionRoutes !== 'object' || Array.isArray(rawSessionRoutes)) {
    return {};
  }
  const out = {};
  for (const [sess, list] of Object.entries(rawSessionRoutes)) {
    const cleanSess = String(sess || '').trim();
    if (!cleanSess || !Array.isArray(list)) continue;
    const routes = [...new Set(list.map((r) => String(r || '').trim()).filter(Boolean))].sort();
    if (routes.length) out[cleanSess] = routes;
  }
  return out;
}

function recordSessionRoute(sessionRoutes, rawSession, key) {
  const cleanSess = typeof rawSession === 'string' ? rawSession.trim() : '';
  if (!cleanSess || !key) return;
  const prev = Array.isArray(sessionRoutes[cleanSess]) ? sessionRoutes[cleanSess] : [];
  sessionRoutes[cleanSess] = [...new Set([...prev, key])].sort();
}

function readRegistryData(projectId, root = workspace()) {
  const file = registryFile(projectId, root);
  if (!existsSync(file)) return { routes: {}, controls: {}, sessionRoutes: {} };
  try {
    const data = readJsonStrict(file);
    const routes = data && typeof data.routes === 'object' && !Array.isArray(data.routes) ? data.routes : {};
    const controls = data && typeof data.controls === 'object' && !Array.isArray(data.controls) ? data.controls : {};
    const sessionRoutes = normalizeSessionRoutes(data?.session_routes);
    return { routes, controls, sessionRoutes };
  } catch {
    return { routes: {}, controls: {}, sessionRoutes: {} };
  }
}

function writeRegistryData(projectId, routes, controls, sessionRoutes = {}, root = workspace()) {
  const file = registryFile(projectId, root);
  const payload = {
    schema: 1,
    project_id: projectId,
    routes,
    controls,
    session_routes: sessionRoutes,
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch {
    // Ignore transient registry write errors; snapshots must never fail on cache persistence.
  }
}

function collectAllRouteTestIds(routes) {
  const all = new Set();
  for (const ids of Object.values(routes)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) all.add(clean);
    }
  }
  return [...all].sort();
}

export function loadObservedTestIds(projectId, { root = workspace() } = {}) {
  const { routes } = readRegistryData(projectId, root);
  return { routes, all: collectAllRouteTestIds(routes) };
}

export function recordObservedTestIds(projectId, url, testIds, { root = workspace(), session = null } = {}) {
  if (!projectId || !Array.isArray(testIds) || testIds.length === 0) return null;
  const cleaned = [...new Set(testIds.map((id) => String(id || '').trim()).filter(Boolean))].sort();
  if (!cleaned.length) return null;
  const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
  const key = routeKey(url);
  const merged = [...new Set([...(Array.isArray(routes[key]) ? routes[key] : []), ...cleaned])].sort();
  routes[key] = merged;
  recordSessionRoute(sessionRoutes, session ?? sessionId(), key);
  writeRegistryData(projectId, routes, controls, sessionRoutes, root);
  return loadObservedTestIds(projectId, { root });
}

function isGlobalNavRef(item) {
  if (!item || typeof item !== 'object') return false;
  if (
    item.in_global_nav === true
    || item.inGlobalNav === true
    || item.global_nav === true
    || item.is_global_nav === true
  ) {
    return true;
  }
  const containerHints = [
    item.container,
    item.landmark,
    item.region,
    item.parent_role,
    item.ancestor,
    item.ancestor_tag,
    item.section,
    item.selector,
    item.dom_path,
  ];
  return containerHints.some((hint) => typeof hint === 'string' && hint.trim() && GLOBAL_NAV_CONTAINER_RE.test(hint));
}

function normalizeControlList(items) {
  if (!Array.isArray(items)) return [];
  const map = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object' || isGlobalNavRef(item)) continue;
    const role = String(item.role || '').trim().toLowerCase();
    const name = String(item.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    const key = `${role}::${name}`;
    if (!map.has(key)) map.set(key, { role, name });
  }
  return [...map.values()].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
}

function resolveTargetRouteSet(activeRoutes, activeSession, sessionRoutes) {
  if (activeRoutes !== null && activeRoutes !== undefined) {
    const set = new Set();
    for (const raw of activeRoutes) {
      const rk = routeKey(raw);
      if (rk) {
        set.add(rk);
        if (rk.startsWith('#/')) set.add(`/${rk}`);
      }
    }
    return set;
  }
  const cleanSess = typeof activeSession === 'string' ? activeSession.trim() : '';
  if (cleanSess && Array.isArray(sessionRoutes[cleanSess]) && sessionRoutes[cleanSess].length > 0) {
    return new Set(sessionRoutes[cleanSess]);
  }
  return null;
}

function detectGlobalChromeControls(routes, allNormalizedByRoute) {
  const globalChromeSet = new Set();
  const globalChromeControls = [];
  const totalDistinctRoutes = new Set([
    ...Object.keys(routes),
    ...Object.keys(allNormalizedByRoute),
  ]).size;
  if (totalDistinctRoutes < GLOBAL_CHROME_MIN_ROUTES) {
    return { globalChromeSet, globalChromeControls };
  }

  const freq = new Map();
  for (const cleanList of Object.values(allNormalizedByRoute)) {
    for (const entry of cleanList) {
      const key = `${entry.role}::${entry.name}`;
      const prev = freq.get(key);
      if (prev) prev.route_count += 1;
      else freq.set(key, { role: entry.role, name: entry.name, route_count: 1 });
    }
  }

  for (const [key, info] of freq.entries()) {
    if (info.route_count >= GLOBAL_CHROME_MIN_ROUTES) {
      globalChromeSet.add(key);
      globalChromeControls.push(info);
    }
  }
  globalChromeControls.sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
  return { globalChromeSet, globalChromeControls };
}

function filterRouteControls(allNormalizedByRoute, targetRouteSet, globalChromeSet) {
  const normalizedControls = {};
  const allControls = [];
  for (const [route, cleanList] of Object.entries(allNormalizedByRoute)) {
    if (targetRouteSet !== null && !targetRouteSet.has(route)) continue;
    const businessList = globalChromeSet.size > 0
      ? cleanList.filter((entry) => !globalChromeSet.has(`${entry.role}::${entry.name}`))
      : cleanList;
    if (!businessList.length) continue;
    normalizedControls[route] = businessList;
    for (const entry of businessList) {
      allControls.push({ route, role: entry.role, name: entry.name });
    }
  }
  return { normalizedControls, allControls };
}

export function loadObservedControls(projectId, {
  root = workspace(),
  activeRoutes = null,
  session = null,
} = {}) {
  const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
  const allNormalizedByRoute = {};
  for (const [route, list] of Object.entries(controls)) {
    const cleanList = normalizeControlList(list);
    if (cleanList.length) allNormalizedByRoute[route] = cleanList;
  }

  const activeSession = session ?? sessionId();
  const targetRouteSet = resolveTargetRouteSet(activeRoutes, activeSession, sessionRoutes);
  const { globalChromeSet, globalChromeControls } = detectGlobalChromeControls(routes, allNormalizedByRoute);
  const { normalizedControls, allControls } = filterRouteControls(allNormalizedByRoute, targetRouteSet, globalChromeSet);

  return {
    routes,
    all_testids: collectAllRouteTestIds(routes),
    controls: normalizedControls,
    all_controls: allControls,
    global_chrome_controls: globalChromeControls,
    session_routes: sessionRoutes,
  };
}

function mapObservedControlItem(item) {
  if (!item || typeof item !== 'object') return null;
  const label = String(item.label || item.name || '').trim();
  if (!label && !item.selector) return null;
  const role = String(item.role || item.tag || '').trim().toLowerCase();
  const tag = item.tag ? String(item.tag).trim().toLowerCase() : '';
  return {
    ...item,
    role,
    tag,
    label,
    in_global_nav: isGlobalNavRef(item),
  };
}

function buildObservedDiscoveryPayload(url, controls) {
  if (!controls || typeof controls !== 'object') return null;
  if (Array.isArray(controls.visible_controls)) {
    return { ...controls, url: controls.url || url };
  }
  const items = Array.isArray(controls) ? controls : Object.values(controls);
  const visibleControls = items.map(mapObservedControlItem).filter(Boolean);
  return visibleControls.length ? { url, visible_controls: visibleControls } : null;
}

export function syncObservedToInventory(projectId, url, controls, opts = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) return null;
  const payload = buildObservedDiscoveryPayload(url, controls);
  if (!payload) return null;
  try {
    return ingestDiscovery(cleanProjectId, payload, {
      url: url || payload.url || '/',
      title: opts.title || '',
      module: opts.module || '',
      source: opts.source || 'observed',
      provenance: opts.provenance || 'observed-testids',
      root: opts.root || workspace(),
    });
  } catch (error) {
    logWarn('observed-testids', 'inventory.sync.failed', {
      code: error?.code || 'INVENTORY_SYNC_ERROR',
      err: error?.message || String(error),
      meta: { projectId: cleanProjectId, url: String(url || '') },
    });
    return null;
  }
}

function extractInteractiveObservedRefs(refs) {
  const extracted = [];
  let skippedGlobalNav = false;
  for (const item of Object.values(refs)) {
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || '').trim().toLowerCase();
    const name = String(item.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    if (isGlobalNavRef(item)) {
      skippedGlobalNav = true;
      continue;
    }
    extracted.push({ role, name });
  }
  return { extracted, skippedGlobalNav };
}

export function recordObservedControls(projectId, url, refs, {
  root = workspace(),
  session = null,
  syncInventory = false,
  title = '',
  module = '',
} = {}) {
  if (!projectId || !refs || typeof refs !== 'object' || Array.isArray(refs)) return null;
  const { extracted, skippedGlobalNav } = extractInteractiveObservedRefs(refs);
  if (!extracted.length && !skippedGlobalNav) return null;

  const activeSession = session ?? sessionId();
  const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
  const key = routeKey(url);
  if (extracted.length) {
    const existing = Array.isArray(controls[key]) ? controls[key] : [];
    controls[key] = normalizeControlList([...existing, ...extracted]);
  }
  recordSessionRoute(sessionRoutes, activeSession, key);
  writeRegistryData(projectId, routes, controls, sessionRoutes, root);
  if (syncInventory) {
    syncObservedToInventory(projectId, url, refs, { root, title, module });
  }
  return loadObservedControls(projectId, { root, session: activeSession });
}

function tokenize(value) {
  return String(value || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function suggestTestIds(missing, candidates, limit = 8) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const target = String(missing || '').toLowerCase();
  const tokens = tokenize(target);
  const scored = candidates.map((cand) => {
    const lower = String(cand).toLowerCase();
    let score = 0;
    if (lower === target) score += 100;
    if (target && (lower.includes(target) || target.includes(lower))) score += 40;
    const candTokens = tokenize(lower);
    for (const tok of tokens) {
      if (candTokens.includes(tok)) score += 20;
      else if (lower.includes(tok)) score += 10;
    }
    return { cand, score };
  });
  scored.sort((a, b) => b.score - a.score || a.cand.localeCompare(b.cand));
  return scored.slice(0, limit).map((item) => item.cand);
}
