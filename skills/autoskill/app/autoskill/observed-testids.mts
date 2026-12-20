// Maintain a per-project registry of observed real data-testid attributes and interactive DOM controls from live snapshots.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonStrict } from './files.mts';
import { ingestDiscovery } from './inventory/index.mts';
import { withProjectLock } from './locking.mts';
import { workspace } from './paths.mts';
import { warn as logWarn } from './runtime-log.mts';
import { sessionId } from './task-context.mts';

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

type ObservedRecord = Record<string, unknown>;
type ObservedControl = { role: string; name: string };
type ObservedRoutes = Record<string, string[]>;
type ObservedControls = Record<string, unknown[]>;
type ObservedSessionRoutes = Record<string, string[]>;
type ObservedGlobalChromeControl = ObservedControl & { route_count: number };

interface ObservedRegistry {
  routes: ObservedRoutes;
  controls: ObservedControls;
  sessionRoutes: ObservedSessionRoutes;
}

export interface ObservedRegistrySnapshot {
  routes: Record<string, string[]>;
  controls: Record<string, ObservedControl[]>;
  sessionRoutes: ObservedSessionRoutes;
}

export interface ObservedDiff {
  session: string;
  routes: Record<string, string[]>;
  controls: Record<string, ObservedControl[]>;
  added_session_routes: string[];
}

interface ObservedEvalResult {
  testids: string[];
  globalNavNames: Set<string>;
  sameOriginLinks: string[];
}

interface SyncObservedOptions {
  title?: string;
  module?: string;
  source?: string;
  provenance?: string;
  root?: string;
}

export function parseObservedEvalResult(raw: unknown): ObservedEvalResult {
  let parsed: unknown = raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  if (Array.isArray(parsed)) {
    return { testids: parsed as string[], globalNavNames: new Set(), sameOriginLinks: [] };
  }
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as ObservedRecord;
    return {
      testids: Array.isArray(rec.testids) ? rec.testids as string[] : [],
      globalNavNames: new Set(Array.isArray(rec.global_nav_names) ? rec.global_nav_names as string[] : []),
      sameOriginLinks: Array.isArray(rec.same_origin_links) ? rec.same_origin_links as string[] : [],
    };
  }
  return { testids: [], globalNavNames: new Set(), sameOriginLinks: [] };
}

export function tagGlobalNavRefs<T>(refs: T, globalNavNames: Set<string> | null | undefined): T {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs) || !globalNavNames || globalNavNames.size === 0) {
    return refs;
  }
  const out: ObservedRecord = {};
  for (const [k, item] of Object.entries(refs as ObservedRecord)) {
    if (item && typeof item === 'object' && globalNavNames.has(String((item as ObservedRecord).name || '').trim())) {
      out[k] = { ...(item as ObservedRecord), in_global_nav: true };
    } else {
      out[k] = item;
    }
  }
  return out as T;
}

export function routeKey(rawUrl: unknown): string {
  const text = String(rawUrl || '').trim();
  if (!text) return '/';
  try {
    const parsed = new URL(text);
    const rawHash = parsed.hash && parsed.hash !== '#' ? (parsed.hash.split('?')[0] ?? '') : '';
    return `${parsed.pathname || '/'}${rawHash}`;
  } catch {
    const stripped = (text.split('?')[0] ?? '').trim();
    return stripped || '/';
  }
}

function registryFile(projectId: string, root: string = workspace()): string {
  const safe = String(projectId || '').replace(SAFE_PROJECT_ID, '_');
  return join(root, '.local', 'observed-testids', `${safe || 'default'}.json`);
}

function normalizeSessionRoutes(rawSessionRoutes: unknown): ObservedSessionRoutes {
  if (!rawSessionRoutes || typeof rawSessionRoutes !== 'object' || Array.isArray(rawSessionRoutes)) {
    return {};
  }
  const out: ObservedSessionRoutes = {};
  for (const [sess, list] of Object.entries(rawSessionRoutes as ObservedRecord)) {
    const cleanSess = String(sess || '').trim();
    if (!cleanSess || !Array.isArray(list)) continue;
    const routes = [...new Set(list.map((r) => String(r || '').trim()).filter(Boolean))].sort();
    if (routes.length) out[cleanSess] = routes;
  }
  return out;
}

function recordSessionRoute(sessionRoutes: ObservedSessionRoutes, rawSession: unknown, key: string): void {
  const cleanSess = typeof rawSession === 'string' ? rawSession.trim() : '';
  if (!cleanSess || !key) return;
  const prev = Array.isArray(sessionRoutes[cleanSess]) ? sessionRoutes[cleanSess] : [];
  sessionRoutes[cleanSess] = [...new Set([...prev, key])].sort();
}

function readRegistryData(projectId: string, root: string = workspace()): ObservedRegistry {
  const file = registryFile(projectId, root);
  if (!existsSync(file)) return { routes: {}, controls: {}, sessionRoutes: {} };
  try {
    const data: unknown = readJsonStrict(file);
    const rec = data && typeof data === 'object' ? data as ObservedRecord : null;
    const routes = rec?.routes && typeof rec.routes === 'object' && !Array.isArray(rec.routes) ? rec.routes as ObservedRoutes : {};
    const controls = rec?.controls && typeof rec.controls === 'object' && !Array.isArray(rec.controls) ? rec.controls as ObservedControls : {};
    const sessionRoutes = normalizeSessionRoutes(rec?.session_routes);
    return { routes, controls, sessionRoutes };
  } catch {
    return { routes: {}, controls: {}, sessionRoutes: {} };
  }
}

function writeRegistryData(
  projectId: string,
  routes: ObservedRoutes,
  controls: ObservedControls,
  sessionRoutes: ObservedSessionRoutes = {},
  root: string = workspace(),
): void {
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

function collectAllRouteTestIds(routes: ObservedRoutes): string[] {
  const all = new Set<string>();
  for (const ids of Object.values(routes)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) all.add(clean);
    }
  }
  return [...all].sort();
}

export function loadObservedTestIds(projectId: string, { root = workspace() }: { root?: string } = {}) {
  const { routes } = readRegistryData(projectId, root);
  return { routes, all: collectAllRouteTestIds(routes) };
}

export function withObservedLock<T>(
  projectId: string,
  callback: () => T,
  { root = workspace() }: { root?: string } = {},
): T {
  if (!projectId) return callback();
  return withProjectLock(projectId, callback, root);
}

export function recordObservedTestIds(
  projectId: string,
  url: unknown,
  testIds: unknown,
  { root = workspace(), session = null }: { root?: string; session?: string | null } = {},
) {
  if (!projectId || !Array.isArray(testIds) || testIds.length === 0) return null;
  const cleaned = [...new Set(testIds.map((id) => String(id || '').trim()).filter(Boolean))].sort();
  if (!cleaned.length) return null;
  return withProjectLock(projectId, () => {
    const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
    const key = routeKey(url);
    const merged = [...new Set([...(Array.isArray(routes[key]) ? routes[key] : []), ...cleaned])].sort();
    routes[key] = merged;
    recordSessionRoute(sessionRoutes, session || sessionId(), key);
    writeRegistryData(projectId, routes, controls, sessionRoutes, root);
    return loadObservedTestIds(projectId, { root });
  }, root);
}

function isGlobalNavRef(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const rec = item as ObservedRecord;
  if (
    rec.in_global_nav === true
    || rec.inGlobalNav === true
    || rec.global_nav === true
    || rec.is_global_nav === true
  ) {
    return true;
  }
  const containerHints = [
    rec.container,
    rec.landmark,
    rec.region,
    rec.parent_role,
    rec.ancestor,
    rec.ancestor_tag,
    rec.section,
    rec.selector,
    rec.dom_path,
  ];
  return containerHints.some((hint) => typeof hint === 'string' && hint.trim() && GLOBAL_NAV_CONTAINER_RE.test(hint));
}

function normalizeControlList(items: unknown): ObservedControl[] {
  if (!Array.isArray(items)) return [];
  const map = new Map<string, ObservedControl>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || isGlobalNavRef(item)) continue;
    const rec = item as ObservedRecord;
    const role = String(rec.role || '').trim().toLowerCase();
    const name = String(rec.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    const key = `${role}::${name}`;
    if (!map.has(key)) map.set(key, { role, name });
  }
  return [...map.values()].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
}

export function snapshotObservedRegistry(projectId: string, { root = workspace() }: { root?: string } = {}): ObservedRegistrySnapshot {
  if (!projectId) return { routes: {}, controls: {}, sessionRoutes: {} };
  const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
  const routesCopy: Record<string, string[]> = {};
  for (const [route, list] of Object.entries(routes)) {
    if (!Array.isArray(list)) continue;
    routesCopy[route] = [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))].sort();
  }
  const controlsCopy: Record<string, ObservedControl[]> = {};
  for (const [route, list] of Object.entries(controls)) {
    controlsCopy[route] = normalizeControlList(list);
  }
  const sessCopy: ObservedSessionRoutes = {};
  for (const [sess, list] of Object.entries(sessionRoutes)) {
    sessCopy[sess] = [...list];
  }
  return { routes: routesCopy, controls: controlsCopy, sessionRoutes: sessCopy };
}

export function mergeObservedDiff(
  base: ObservedDiff | null | undefined,
  before: ObservedRegistrySnapshot,
  after: ObservedRegistrySnapshot,
  rawSession: string,
): ObservedDiff {
  const session = rawSession.trim();
  const routesOut: Record<string, Set<string>> = {};
  const controlsOut: Record<string, Map<string, ObservedControl>> = {};
  const addedSessRoutes = new Set<string>(Array.isArray(base?.added_session_routes) ? base.added_session_routes : []);

  if (base?.routes) {
    for (const [route, ids] of Object.entries(base.routes)) {
      routesOut[route] = new Set(Array.isArray(ids) ? ids : []);
    }
  }
  if (base?.controls) {
    for (const [route, list] of Object.entries(base.controls)) {
      const map = new Map<string, ObservedControl>();
      for (const ctrl of Array.isArray(list) ? list : []) {
        map.set(`${ctrl.role}::${ctrl.name}`, ctrl);
      }
      controlsOut[route] = map;
    }
  }

  for (const [route, afterIds] of Object.entries(after.routes)) {
    const prevSet = new Set(before.routes[route] ?? []);
    for (const id of afterIds) {
      if (prevSet.has(id)) continue;
      const bucket = routesOut[route] ?? (routesOut[route] = new Set());
      bucket.add(id);
    }
  }
  for (const [route, afterList] of Object.entries(after.controls)) {
    const prevSet = new Set((before.controls[route] ?? []).map((c) => `${c.role}::${c.name}`));
    for (const ctrl of afterList) {
      const key = `${ctrl.role}::${ctrl.name}`;
      if (prevSet.has(key)) continue;
      const bucket = controlsOut[route] ?? (controlsOut[route] = new Map());
      bucket.set(key, ctrl);
    }
  }
  if (session) {
    const prevSess = new Set(before.sessionRoutes[session] ?? []);
    for (const route of after.sessionRoutes[session] ?? []) {
      if (!prevSess.has(route)) addedSessRoutes.add(route);
    }
  }

  const routes: Record<string, string[]> = {};
  for (const [route, set] of Object.entries(routesOut)) {
    if (set.size > 0) routes[route] = [...set].sort();
  }
  const controls: Record<string, ObservedControl[]> = {};
  for (const [route, map] of Object.entries(controlsOut)) {
    if (map.size > 0) controls[route] = [...map.values()].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
  }
  return {
    session: session || base?.session || '',
    routes,
    controls,
    added_session_routes: [...addedSessRoutes].sort(),
  };
}

export function rollbackObservedDiff(
  projectId: string,
  diff: ObservedDiff | null | undefined,
  { root = workspace() }: { root?: string } = {},
): { removed_testids: number; removed_controls: number; removed_session_routes: number } {
  if (!projectId || !diff) {
    return { removed_testids: 0, removed_controls: 0, removed_session_routes: 0 };
  }
  return withProjectLock(projectId, () => {
    const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
    const targetSession = typeof diff.session === 'string' ? diff.session.trim() : '';
    const claimedByOtherSession = (route: string): boolean => {
      for (const [sess, list] of Object.entries(sessionRoutes)) {
        if (targetSession && sess === targetSession) continue;
        if (Array.isArray(list) && list.includes(route)) return true;
      }
      return false;
    };

    let removedTestIds = 0;
    let removedControls = 0;
    let removedSessionRoutes = 0;

    for (const [route, addedIds] of Object.entries(diff.routes ?? {})) {
      if (!Array.isArray(addedIds) || !addedIds.length || !Array.isArray(routes[route])) continue;
      if (claimedByOtherSession(route)) continue;
      const drop = new Set(addedIds.map((id) => String(id || '').trim()).filter(Boolean));
      const kept = routes[route].filter((id) => !drop.has(String(id || '').trim()));
      removedTestIds += routes[route].length - kept.length;
      if (kept.length > 0) routes[route] = kept;
      else Reflect.deleteProperty(routes, route);
    }

    for (const [route, addedControls] of Object.entries(diff.controls ?? {})) {
      if (!Array.isArray(addedControls) || !addedControls.length || !Array.isArray(controls[route])) continue;
      if (claimedByOtherSession(route)) continue;
      const drop = new Set(addedControls.map((c) => `${String(c.role || '').trim().toLowerCase()}::${String(c.name || '').trim()}`));
      const existingNorm = normalizeControlList(controls[route]);
      const kept = existingNorm.filter((c) => !drop.has(`${c.role}::${c.name}`));
      removedControls += existingNorm.length - kept.length;
      if (kept.length > 0) controls[route] = kept;
      else Reflect.deleteProperty(controls, route);
    }

    if (targetSession && Array.isArray(sessionRoutes[targetSession]) && Array.isArray(diff.added_session_routes)) {
      const dropRoutes = new Set(diff.added_session_routes.map((r) => String(r || '').trim()).filter(Boolean));
      const keptRoutes = sessionRoutes[targetSession].filter((r) => !dropRoutes.has(r));
      removedSessionRoutes += sessionRoutes[targetSession].length - keptRoutes.length;
      if (keptRoutes.length > 0) sessionRoutes[targetSession] = keptRoutes;
      else Reflect.deleteProperty(sessionRoutes, targetSession);
    }

    if (removedTestIds > 0 || removedControls > 0 || removedSessionRoutes > 0) {
      writeRegistryData(projectId, routes, controls, sessionRoutes, root);
    }
    return {
      removed_testids: removedTestIds,
      removed_controls: removedControls,
      removed_session_routes: removedSessionRoutes,
    };
  }, root);
}

function resolveTargetRouteSet(
  activeRoutes: Iterable<unknown> | null | undefined,
  activeSession: unknown,
  sessionRoutes: ObservedSessionRoutes,
): Set<string> | null {
  if (activeRoutes !== null && activeRoutes !== undefined) {
    const set = new Set<string>();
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
  const routesForSess = cleanSess ? sessionRoutes[cleanSess] : undefined;
  if (Array.isArray(routesForSess) && routesForSess.length > 0) {
    return new Set(routesForSess);
  }
  if (cleanSess && Object.keys(sessionRoutes).length > 0) {
    return new Set<string>();
  }
  return null;
}

function detectGlobalChromeControls(
  routes: ObservedRoutes,
  allNormalizedByRoute: Record<string, ObservedControl[]>,
): { globalChromeSet: Set<string>; globalChromeControls: ObservedGlobalChromeControl[] } {
  const globalChromeSet = new Set<string>();
  const globalChromeControls: ObservedGlobalChromeControl[] = [];
  const totalDistinctRoutes = new Set([
    ...Object.keys(routes),
    ...Object.keys(allNormalizedByRoute),
  ]).size;
  if (totalDistinctRoutes < GLOBAL_CHROME_MIN_ROUTES) {
    return { globalChromeSet, globalChromeControls };
  }

  const freq = new Map<string, ObservedGlobalChromeControl>();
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

function filterRouteControls(
  allNormalizedByRoute: Record<string, ObservedControl[]>,
  targetRouteSet: Set<string> | null,
  globalChromeSet: Set<string>,
) {
  const normalizedControls: Record<string, ObservedControl[]> = {};
  const allControls: Array<ObservedControl & { route: string }> = [];
  const seenGlobalControls = new Set<string>();
  for (const [route, cleanList] of Object.entries(allNormalizedByRoute)) {
    if (targetRouteSet !== null && !targetRouteSet.has(route)) continue;
    const businessList = globalChromeSet.size > 0
      ? cleanList.filter((entry) => !globalChromeSet.has(`${entry.role}::${entry.name}`))
      : cleanList;
    if (!businessList.length) continue;
    normalizedControls[route] = businessList;
    for (const entry of businessList) {
      const dedupKey = `${entry.role.toLowerCase()}::${entry.name.trim().toLowerCase()}`;
      if (seenGlobalControls.has(dedupKey)) continue;
      seenGlobalControls.add(dedupKey);
      allControls.push({ route, role: entry.role, name: entry.name });
    }
  }
  return { normalizedControls, allControls };
}

export function loadObservedControls(projectId: string, {
  root = workspace(),
  activeRoutes = null,
  session = null,
}: {
  root?: string;
  activeRoutes?: Iterable<unknown> | null;
  session?: string | null;
} = {}) {
  const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
  const allNormalizedByRoute: Record<string, ObservedControl[]> = {};
  for (const [route, list] of Object.entries(controls)) {
    const cleanList = normalizeControlList(list);
    if (cleanList.length) allNormalizedByRoute[route] = cleanList;
  }

  const activeSession = session || sessionId();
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

function mapObservedControlItem(item: unknown): ObservedRecord | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as ObservedRecord;
  const label = String(rec.label || rec.name || '').trim();
  if (!label && !rec.selector) return null;
  const role = String(rec.role || rec.tag || '').trim().toLowerCase();
  const tag = rec.tag ? String(rec.tag).trim().toLowerCase() : '';
  return {
    ...rec,
    role,
    tag,
    label,
    in_global_nav: isGlobalNavRef(rec),
  };
}

function buildObservedDiscoveryPayload(url: unknown, controls: unknown): ObservedRecord | null {
  if (!controls || typeof controls !== 'object') return null;
  const rec = controls as ObservedRecord;
  if (Array.isArray(rec.visible_controls)) {
    return { ...rec, url: rec.url || url };
  }
  const items = Array.isArray(controls) ? controls : Object.values(rec);
  const visibleControls = items.map(mapObservedControlItem).filter((item): item is ObservedRecord => item !== null);
  return visibleControls.length ? { url, visible_controls: visibleControls } : null;
}

export function syncObservedToInventory(projectId: string, url: unknown, controls: unknown, opts: SyncObservedOptions = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) return null;
  const payload = buildObservedDiscoveryPayload(url, controls);
  if (!payload) return null;
  try {
    return ingestDiscovery(cleanProjectId, payload, {
      url: String(url || payload.url || '/'),
      title: opts.title || '',
      module: opts.module || '',
      source: opts.source || 'observed',
      provenance: opts.provenance || 'observed-testids',
      root: opts.root || workspace(),
    });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code || '') : 'INVENTORY_SYNC_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    logWarn('observed-testids', 'inventory.sync.failed', {
      code: code || 'INVENTORY_SYNC_ERROR',
      err: message,
      meta: { projectId: cleanProjectId, url: String(url || '') },
    });
    return null;
  }
}

function extractInteractiveObservedRefs(refs: ObservedRecord): { extracted: ObservedControl[]; skippedGlobalNav: boolean } {
  const extracted: ObservedControl[] = [];
  let skippedGlobalNav = false;
  for (const item of Object.values(refs)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as ObservedRecord;
    const role = String(rec.role || '').trim().toLowerCase();
    const name = String(rec.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    if (isGlobalNavRef(rec)) {
      skippedGlobalNav = true;
      continue;
    }
    extracted.push({ role, name });
  }
  return { extracted, skippedGlobalNav };
}

export function recordObservedControls(projectId: string, url: unknown, refs: unknown, {
  root = workspace(),
  session = null,
  syncInventory = false,
  title = '',
  module = '',
}: {
  root?: string;
  session?: string | null;
  syncInventory?: boolean;
  title?: string;
  module?: string;
} = {}) {
  if (!projectId || !refs || typeof refs !== 'object' || Array.isArray(refs)) return null;
  const { extracted, skippedGlobalNav } = extractInteractiveObservedRefs(refs as ObservedRecord);
  if (!extracted.length && !skippedGlobalNav) return null;

  const activeSession = session || sessionId();
  withProjectLock(projectId, () => {
    const { routes, controls, sessionRoutes } = readRegistryData(projectId, root);
    const key = routeKey(url);
    if (extracted.length) {
      const existing = Array.isArray(controls[key]) ? controls[key] : [];
      controls[key] = normalizeControlList([...existing, ...extracted]);
    }
    recordSessionRoute(sessionRoutes, activeSession, key);
    writeRegistryData(projectId, routes, controls, sessionRoutes, root);
  }, root);
  if (syncInventory) {
    syncObservedToInventory(projectId, url, refs, { root, title, module });
  }
  return loadObservedControls(projectId, { root, session: activeSession });
}

function tokenize(value: unknown): string[] {
  return String(value || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function suggestTestIds(missing: unknown, candidates: unknown, limit = 8): string[] {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const target = String(missing || '').toLowerCase();
  const tokens = tokenize(target);
  const scored = candidates.map((cand) => {
    const candStr = String(cand);
    const lower = candStr.toLowerCase();
    let score = 0;
    if (lower === target) score += 100;
    if (target && (lower.includes(target) || target.includes(lower))) score += 40;
    const candTokens = tokenize(lower);
    for (const tok of tokens) {
      if (candTokens.includes(tok)) score += 20;
      else if (lower.includes(tok)) score += 10;
    }
    return { cand: candStr, score };
  });
  scored.sort((a, b) => b.score - a.score || a.cand.localeCompare(b.cand));
  return scored.slice(0, limit).map((item) => item.cand);
}
