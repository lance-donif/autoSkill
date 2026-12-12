// Route normalization, canonical IDs, and duplicate merging for feature inventory records.
import { createHash } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_RE = /^\d+$/;
const HEX_TOKEN_RE = /^(?:[0-9a-f]{16,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,})$/i;
const PLACEHOLDER_RE = /^:(?:id|uuid)$/;

function shortHash(value, length = 10) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, length);
}

export function normalizeSegment(segment) {
  const clean = String(segment || '').trim();
  if (!clean) return '';
  if (PLACEHOLDER_RE.test(clean)) return clean;
  if (UUID_RE.test(clean)) return ':uuid';
  if (NUMERIC_ID_RE.test(clean)) return ':id';
  if (HEX_TOKEN_RE.test(clean)) return ':id';
  return clean;
}

function normalizePathString(rawPath) {
  const withoutQuery = String(rawPath || '').split('?')[0].trim();
  const segments = withoutQuery.split('/').filter(Boolean).map(normalizeSegment);
  return segments.length ? `/${segments.join('/')}` : '/';
}

export function normalizeRoutePattern(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '/';
  try {
    const parsed = new URL(text);
    const pathPart = normalizePathString(parsed.pathname);
    const rawHash = parsed.hash && parsed.hash !== '#' ? parsed.hash.slice(1).split('?')[0] : '';
    if (!rawHash) return pathPart;
    const hashPart = normalizePathString(rawHash);
    return pathPart === '/' ? `/#${hashPart}` : `${pathPart}#${hashPart}`;
  } catch {
    const hashIndex = text.indexOf('#');
    if (hashIndex === -1) return normalizePathString(text);
    const beforeHash = text.slice(0, hashIndex).trim();
    const afterHash = text.slice(hashIndex + 1).trim();
    const pathPart = beforeHash ? normalizePathString(beforeHash) : '/';
    if (!afterHash) return pathPart;
    const hashPart = normalizePathString(afterHash);
    return pathPart === '/' ? `/#${hashPart}` : `${pathPart}#${hashPart}`;
  }
}

export function canonicalizeToken(raw, fallback = 'UNKNOWN') {
  const text = String(raw || '').trim();
  if (!text) return fallback;
  const cleaned = text
    .replaceAll(':', ' ')
    .replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return cleaned || fallback;
}

export function canonicalizePageId(routePattern, moduleName = '') {
  const normalized = normalizeRoutePattern(routePattern);
  const rawParts = normalized
    .replaceAll('#', '/')
    .split('/')
    .filter(Boolean)
    .map((part) => canonicalizeToken(part === ':id' ? 'ID' : part === ':uuid' ? 'UUID' : part, 'SEG'));
  if (!rawParts.length) {
    const mod = canonicalizeToken(moduleName, '');
    return mod ? `PAGE.${mod}.ROOT` : 'PAGE.ROOT';
  }
  return `PAGE.${rawParts.slice(0, 6).join('.')}`;
}

export function canonicalizeFeatureId(moduleOrDomain, featureName, pageId = '') {
  const rawName = String(featureName || '').trim();
  if (rawName.includes('.') && !moduleOrDomain) {
    const dotted = rawName.split('.').map((part) => canonicalizeToken(part, '')).filter(Boolean);
    if (dotted.length >= 2) return dotted.slice(0, 4).join('.');
  }
  const domainFallback = String(pageId || '')
    .replace(/^PAGE\./, '')
    .split('.')
    .find((part) => part && part !== 'ID' && part !== 'UUID' && part !== 'ROOT') || 'GENERAL';
  const domain = canonicalizeToken(moduleOrDomain, domainFallback);
  const feature = canonicalizeToken(rawName, 'ACTION');
  if (feature.startsWith(`${domain}.`) || feature.startsWith(`${domain}_`)) {
    const rest = feature.slice(domain.length + 1);
    return rest ? `${domain}.${rest}` : `${domain}.ACTION`;
  }
  return `${domain}.${feature}`;
}

export function canonicalizeControlId(pageId, control = {}) {
  const role = String(control.role || control.tag || 'control').trim().toLowerCase();
  const selector = String(control.selector || '').trim();
  const clickTarget = String(control.click_target || '').trim();
  const label = String(control.label || control.name || '').trim();
  const identity = selector || clickTarget || `${role}:${label}`;
  const digest = shortHash(`${pageId}|${role}|${identity}`, 12);
  return `ctrl-${digest}`;
}

function pickEarlier(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return a <= b ? a : b;
}

function pickLater(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return a >= b ? a : b;
}

export function mergePages(existing, incoming) {
  if (!existing) return { ...incoming };
  if (!incoming) return { ...existing };
  const existingMeta = existing.metadata && typeof existing.metadata === 'object' ? existing.metadata : {};
  const incomingMeta = incoming.metadata && typeof incoming.metadata === 'object' ? incoming.metadata : {};
  return {
    ...existing,
    ...incoming,
    page_id: existing.page_id || incoming.page_id,
    route_pattern: existing.route_pattern || incoming.route_pattern,
    sample_url: incoming.sample_url || existing.sample_url || '',
    title: incoming.title || existing.title || '',
    module: incoming.module || existing.module || '',
    state_hash: incoming.state_hash || existing.state_hash || '',
    status: incoming.status || existing.status || 'discovered',
    first_seen_at: pickEarlier(existing.first_seen_at, incoming.first_seen_at),
    last_seen_at: pickLater(existing.last_seen_at, incoming.last_seen_at),
    metadata: { ...existingMeta, ...incomingMeta },
  };
}

export function deduplicatePages(pages) {
  if (!Array.isArray(pages)) return [];
  const map = new Map();
  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    const routePattern = normalizeRoutePattern(page.route_pattern || page.sample_url || page.url || '/');
    const pageId = page.page_id || canonicalizePageId(routePattern, page.module);
    const normalized = { ...page, page_id: pageId, route_pattern: routePattern };
    map.set(pageId, mergePages(map.get(pageId), normalized));
  }
  return [...map.values()];
}

function controlDedupKey(control) {
  if (control.control_id) return control.control_id;
  const pageId = String(control.page_id || '');
  const role = String(control.role || control.tag || '').trim().toLowerCase();
  const selector = String(control.selector || '').trim();
  const label = String(control.label || control.name || '').trim();
  return `${pageId}|${role}|${selector || label}`;
}

export function mergeControlPair(existing, incoming, mergeConstraintFn = null) {
  if (!existing) return { ...incoming };
  if (!incoming) return { ...existing };
  const mergedConstraints = typeof mergeConstraintFn === 'function'
    ? mergeConstraintFn(existing.constraints, incoming.constraints)
    : (incoming.constraints || existing.constraints || {});
  return {
    ...existing,
    ...incoming,
    control_id: existing.control_id || incoming.control_id,
    page_id: existing.page_id || incoming.page_id,
    feature_id: incoming.feature_id || existing.feature_id || '',
    label: incoming.label || existing.label || '',
    role: incoming.role || existing.role || '',
    tag: incoming.tag || existing.tag || '',
    input_type: incoming.input_type || existing.input_type || '',
    selector: incoming.selector || existing.selector || '',
    click_target: incoming.click_target || existing.click_target || '',
    constraints: mergedConstraints,
    in_dialog: Boolean(existing.in_dialog || incoming.in_dialog),
    in_global_nav: Boolean(incoming.in_global_nav ?? existing.in_global_nav),
    source: incoming.source || existing.source || 'dom',
    last_seen_at: pickLater(existing.last_seen_at, incoming.last_seen_at),
  };
}

export function mergeControls(existingList, incomingList, mergeConstraintFn = null) {
  const map = new Map();
  for (const list of [existingList, incomingList]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = controlDedupKey(item);
      map.set(key, mergeControlPair(map.get(key), item, mergeConstraintFn));
    }
  }
  return [...map.values()];
}

export function deduplicateControls(controls, mergeConstraintFn = null) {
  return mergeControls([], controls, mergeConstraintFn);
}
