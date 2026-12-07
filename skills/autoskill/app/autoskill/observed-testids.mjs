// Maintain a per-project registry of observed real data-testid attributes and interactive DOM controls from live snapshots.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { workspace } from './paths.mjs';

const SAFE_PROJECT_ID = /[^A-Za-z0-9._-]/g;

export const INTERACTIVE_ROLES = new Set([
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'option',
]);

export const COLLECT_TESTIDS_JS = "JSON.stringify([...new Set(Array.from(document.querySelectorAll('[data-testid]')).map((el) => String(el.getAttribute('data-testid') || '').trim()).filter(Boolean))])";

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

function readRegistryData(projectId, root = workspace()) {
  const file = registryFile(projectId, root);
  if (!existsSync(file)) return { routes: {}, controls: {} };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const routes = data && typeof data.routes === 'object' && !Array.isArray(data.routes) ? data.routes : {};
    const controls = data && typeof data.controls === 'object' && !Array.isArray(data.controls) ? data.controls : {};
    return { routes, controls };
  } catch {
    return { routes: {}, controls: {} };
  }
}

function writeRegistryData(projectId, routes, controls, root = workspace()) {
  const file = registryFile(projectId, root);
  const payload = { schema: 1, project_id: projectId, routes, controls };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch {
    // Ignore transient registry write errors; snapshots must never fail on cache persistence.
  }
}

export function loadObservedTestIds(projectId, { root = workspace() } = {}) {
  const { routes } = readRegistryData(projectId, root);
  const all = new Set();
  for (const ids of Object.values(routes)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) all.add(clean);
    }
  }
  return { routes, all: [...all].sort() };
}

export function recordObservedTestIds(projectId, url, testIds, { root = workspace() } = {}) {
  if (!projectId || !Array.isArray(testIds) || testIds.length === 0) return null;
  const cleaned = [...new Set(testIds.map((id) => String(id || '').trim()).filter(Boolean))].sort();
  if (!cleaned.length) return null;
  const { routes, controls } = readRegistryData(projectId, root);
  const key = routeKey(url);
  const merged = [...new Set([...(Array.isArray(routes[key]) ? routes[key] : []), ...cleaned])].sort();
  routes[key] = merged;
  writeRegistryData(projectId, routes, controls, root);
  return loadObservedTestIds(projectId, { root });
}

function normalizeControlList(items) {
  if (!Array.isArray(items)) return [];
  const map = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || '').trim().toLowerCase();
    const name = String(item.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    const key = `${role}::${name}`;
    if (!map.has(key)) map.set(key, { role, name });
  }
  return [...map.values()].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
}

export function loadObservedControls(projectId, { root = workspace() } = {}) {
  const { routes, controls } = readRegistryData(projectId, root);
  const testids = new Set();
  for (const ids of Object.values(routes)) {
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) testids.add(clean);
    }
  }
  const normalizedControls = {};
  const allControls = [];
  for (const [route, list] of Object.entries(controls)) {
    const cleanList = normalizeControlList(list);
    if (!cleanList.length) continue;
    normalizedControls[route] = cleanList;
    for (const entry of cleanList) {
      allControls.push({ route, role: entry.role, name: entry.name });
    }
  }
  return {
    routes,
    all_testids: [...testids].sort(),
    controls: normalizedControls,
    all_controls: allControls,
  };
}

export function recordObservedControls(projectId, url, refs, { root = workspace() } = {}) {
  if (!projectId || !refs || typeof refs !== 'object' || Array.isArray(refs)) return null;
  const extracted = [];
  for (const item of Object.values(refs)) {
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || '').trim().toLowerCase();
    const name = String(item.name || '').trim();
    if (!INTERACTIVE_ROLES.has(role) || !name) continue;
    extracted.push({ role, name });
  }
  if (!extracted.length) return null;
  const { routes, controls } = readRegistryData(projectId, root);
  const key = routeKey(url);
  const existing = Array.isArray(controls[key]) ? controls[key] : [];
  controls[key] = normalizeControlList([...existing, ...extracted]);
  writeRegistryData(projectId, routes, controls, root);
  return loadObservedControls(projectId, { root });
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
