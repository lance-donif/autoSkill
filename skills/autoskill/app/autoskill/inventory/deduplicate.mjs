// Route normalization, modal/tab/business-state canonical IDs, and priority-aware duplicate merging.
import { createHash } from 'node:crypto';
import { pickHigherConstraintSource } from './constraints.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_RE = /^\d+$/;
const HEX_OR_ULID_RE = /^(?:[0-9a-f]{16,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}|[0-7][0-9a-hjkmnp-tv-z]{25})$/i;
const PREFIXED_UNDERSCORE_ID_RE = /^(?!step_|wizard_|tab_|v\d)[a-z]{2,14}_(?:\d+|[a-z0-9]*\d[a-z0-9]{2,})$/i;
const PREFIXED_DASH_ID_RE = /^(?!step-|wizard-|tab-|col-|row-|v\d)[a-z]{2,14}-\d+$/i;
const PLACEHOLDER_RE = /^:[a-zA-Z_][a-zA-Z0-9_]*$/;
const HTML_TAGS = new Set(['input', 'select', 'textarea', 'button', 'a', 'form', 'dialog', 'summary', 'option', 'label', 'div', 'span', 'li']);

function shortHash(value, length = 10) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, length);
}

function hasNonAscii(text) {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

export function normalizeSegment(segment) {
  const clean = String(segment || '').trim();
  if (!clean) return '';
  if (clean === ':uuid') return ':id';
  if (PLACEHOLDER_RE.test(clean)) return clean;
  if (
    UUID_RE.test(clean)
    || NUMERIC_ID_RE.test(clean)
    || HEX_OR_ULID_RE.test(clean)
    || PREFIXED_UNDERSCORE_ID_RE.test(clean)
    || PREFIXED_DASH_ID_RE.test(clean)
  ) {
    return ':id';
  }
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
  const ascii = text
    .replaceAll(':', ' ')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  if (!hasNonAscii(text)) {
    return ascii || fallback;
  }
  const digest = shortHash(text, 8).toUpperCase();
  return ascii ? `${ascii}_U${digest}` : `U${digest}`;
}

function buildStateSuffixes(stateContext) {
  if (!stateContext || typeof stateContext !== 'object') return [];
  const suffixes = [];
  const activeTab = String(stateContext.activeTab ?? stateContext.active_tab ?? stateContext.tab ?? '').trim();
  const businessState = String(stateContext.businessState ?? stateContext.business_state ?? stateContext.state ?? '').trim();
  const dialog = String(stateContext.dialog ?? stateContext.dialog_label ?? stateContext.modal ?? '').trim();
  if (activeTab) suffixes.push(`TAB_${canonicalizeToken(activeTab, 'ACTIVE')}`);
  if (businessState) suffixes.push(`STATE_${canonicalizeToken(businessState, 'DEFAULT')}`);
  if (dialog) suffixes.push(`DLG_${canonicalizeToken(dialog, 'MODAL')}`);
  return suffixes;
}

export function canonicalizePageId(routePattern, moduleName = '', stateContext = null) {
  const normalized = normalizeRoutePattern(routePattern);
  const rawParts = normalized
    .replaceAll('#', '/')
    .split('/')
    .filter(Boolean)
    .map((part) => canonicalizeToken(part === ':id' || part === ':uuid' ? 'ID' : part, 'SEG'));
  const mod = canonicalizeToken(moduleName, '');
  const base = rawParts.length
    ? `PAGE.${rawParts.slice(0, 6).join('.')}`
    : (mod ? `PAGE.${mod}.ROOT` : 'PAGE.ROOT');
  const suffixes = buildStateSuffixes(stateContext);
  return suffixes.length ? `${base}.${suffixes.join('.')}` : base;
}

function isQualifierPart(part) {
  return part === 'ID' || part === 'UUID' || part === 'ROOT' || part.startsWith('TAB_') || part.startsWith('DLG_') || part.startsWith('STATE_');
}

export function canonicalizeFeatureId(moduleOrDomain, featureName, pageId = '') {
  const rawName = String(featureName || '').trim();
  if (rawName.includes('.') && !moduleOrDomain && !hasNonAscii(rawName)) {
    const dotted = rawName.split('.').map((part) => canonicalizeToken(part, '')).filter(Boolean);
    if (dotted.length >= 2) return dotted.slice(0, 4).join('.');
  }
  const domainFallback = String(pageId || '')
    .replace(/^PAGE\./, '')
    .split('.')
    .find((part) => part && !isQualifierPart(part))
    || 'GENERAL';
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
  const inputType = String(control.input_type || '').trim().toLowerCase();
  const scope = control.in_dialog
    ? `dialog:${String(control.dialog_label || 'modal').trim().toLowerCase()}`
    : 'page';
  const selector = String(control.selector || '').trim();
  const field = String(control.field || control.name || '').trim();
  const clickTarget = String(control.click_target || '').trim();
  const label = String(control.label || control.name || '').trim();
  const identity = selector || field || clickTarget || `${role}:${label}`;
  const digest = shortHash(`${pageId}|${scope}|${role}|${inputType}|${identity}`, 12);
  return `ctrl-${digest}`;
}

function pickEarlier(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return a.localeCompare(b) <= 0 ? a : b;
}

function pickLater(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return a.localeCompare(b) >= 0 ? a : b;
}

function pickText(preferred, fallback) {
  return preferred || fallback || '';
}

export function mergePages(existing, incoming) {
  if (!existing) return { ...incoming };
  if (!incoming) return { ...existing };
  const existingMeta = existing.metadata && typeof existing.metadata === 'object' ? existing.metadata : {};
  const incomingMeta = incoming.metadata && typeof incoming.metadata === 'object' ? incoming.metadata : {};
  return {
    ...existing,
    ...incoming,
    page_id: pickText(existing.page_id, incoming.page_id),
    route_pattern: pickText(existing.route_pattern, incoming.route_pattern),
    sample_url: pickText(incoming.sample_url, existing.sample_url),
    title: pickText(incoming.title, existing.title),
    module: pickText(incoming.module, existing.module),
    state_hash: pickText(incoming.state_hash, existing.state_hash),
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
    const pageId = page.page_id || canonicalizePageId(routePattern, page.module, page.metadata);
    const normalized = { ...page, page_id: pageId, route_pattern: routePattern };
    map.set(pageId, mergePages(map.get(pageId), normalized));
  }
  return [...map.values()];
}

function controlDedupKey(control) {
  if (control.control_id) return control.control_id;
  const pageId = String(control.page_id || '');
  const scope = control.in_dialog ? 'dialog' : 'page';
  const role = String(control.role || control.tag || '').trim().toLowerCase();
  const identity = String(control.selector || control.field || control.label || control.name || '').trim();
  return `${pageId}|${scope}|${role}|${identity}`;
}

function pickPreferredTag(existingTag, incomingTag) {
  const prev = String(existingTag || '').trim().toLowerCase();
  const next = String(incomingTag || '').trim().toLowerCase();
  if (HTML_TAGS.has(next)) return next;
  if (HTML_TAGS.has(prev)) return prev;
  return next || prev;
}

function pickPreferredKind(existingKind, incomingKind) {
  if (incomingKind && incomingKind !== 'action') return incomingKind;
  return pickText(existingKind, incomingKind);
}

function pickNonEmptyLocator(existingLocator, incomingLocator) {
  if (typeof incomingLocator === 'string' && incomingLocator.trim()) return incomingLocator;
  if (Array.isArray(incomingLocator) && incomingLocator.length > 0) return incomingLocator;
  if (incomingLocator && typeof incomingLocator === 'object' && Object.keys(incomingLocator).length > 0) {
    return incomingLocator;
  }
  return existingLocator || {};
}

function resolveMergedConstraints(existing, incoming, mergeConstraintFn) {
  const prev = existing.constraints_meta || existing.constraints;
  const next = incoming.constraints_meta || incoming.constraints;
  if (typeof mergeConstraintFn === 'function') return mergeConstraintFn(prev, next);
  return incoming.constraints || existing.constraints || {};
}

export function mergeControlPair(existing, incoming, mergeConstraintFn = null) {
  if (!existing) return { ...incoming };
  if (!incoming) return { ...existing };

  return {
    ...existing,
    ...incoming,
    control_id: pickText(existing.control_id, incoming.control_id),
    page_id: pickText(existing.page_id, incoming.page_id),
    feature_id: pickText(incoming.feature_id, existing.feature_id),
    name: pickText(incoming.name, existing.name),
    label: pickText(incoming.label, existing.label),
    field: pickText(incoming.field, existing.field),
    role: pickText(incoming.role, existing.role),
    tag: pickPreferredTag(existing.tag, incoming.tag),
    input_type: pickText(incoming.input_type, existing.input_type),
    control_kind: pickPreferredKind(existing.control_kind, incoming.control_kind),
    selector: pickText(incoming.selector, existing.selector),
    click_target: pickText(incoming.click_target, existing.click_target),
    locator: pickNonEmptyLocator(existing.locator, incoming.locator),
    constraints: resolveMergedConstraints(existing, incoming, mergeConstraintFn),
    in_dialog: Boolean(incoming.in_dialog ?? existing.in_dialog),
    in_global_nav: Boolean(incoming.in_global_nav ?? existing.in_global_nav),
    source: pickHigherConstraintSource(existing.source, incoming.source),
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
