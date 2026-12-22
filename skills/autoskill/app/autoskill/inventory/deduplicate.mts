// Route normalization, modal/tab/business-state canonical IDs, and priority-aware duplicate merging.
import { textOrEmpty } from '../core/text.mts';
import { shortSha256 } from '../files.mts';
import { pickHigherConstraintSource } from './constraints.mts';
import { pickText } from './shared.mts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_RE = /^\d+$/;
const HEX_OR_ULID_RE = /^(?:[0-9a-f]{16,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}|[0-7][0-9a-hjkmnp-tv-z]{25})$/i;
const PREFIXED_UNDERSCORE_ID_RE = /^(?!step_|wizard_|tab_|v\d)[a-z]{2,14}_(?:\d+|[a-z0-9]*\d[a-z0-9]{2,})$/i;
const PREFIXED_DASH_ID_RE = /^(?!step-|wizard-|tab-|col-|row-|v\d)[a-z]{2,14}-\d+$/i;
const PLACEHOLDER_RE = /^:[a-zA-Z_][a-zA-Z0-9_]*$/;
const HTML_TAGS = new Set(['input', 'select', 'textarea', 'button', 'a', 'form', 'dialog', 'summary', 'option', 'label', 'div', 'span', 'li']);

export type MergeConstraintFn = (prev: unknown, next: unknown) => unknown;

export interface StateContext {
  activeTab?: unknown;
  active_tab?: unknown;
  tab?: unknown;
  businessState?: unknown;
  business_state?: unknown;
  state?: unknown;
  dialog?: unknown;
  dialog_label?: unknown;
  modal?: unknown;
  [key: string]: unknown;
}

export interface InventoryPageLike {
  page_id?: string;
  route_pattern?: string;
  sample_url?: string;
  title?: string;
  module?: string;
  state_hash?: string;
  status?: string;
  first_seen_at?: string;
  last_seen_at?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface InventoryControlLike {
  control_id?: string;
  page_id?: string;
  feature_id?: string;
  name?: string;
  label?: string;
  field?: string;
  role?: string;
  tag?: string;
  input_type?: string;
  control_kind?: string;
  selector?: string;
  click_target?: string;
  locator?: unknown;
  constraints?: unknown;
  constraints_meta?: unknown;
  constraint_sources?: Record<string, string | null | undefined>;
  in_dialog?: unknown;
  in_global_nav?: unknown;
  dialog_label?: unknown;
  frame_path?: unknown;
  frame_selector?: unknown;
  shadow_path?: unknown;
  source?: string;
  last_seen_at?: string;
  [key: string]: unknown;
}

function shortHash(value: unknown, length = 10): string {
  return shortSha256(String(value || ''), length);
}

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

export function normalizeSegment(segment: unknown): string {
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

function normalizePathString(rawPath: unknown): string {
  const withoutQuery = (String(rawPath || '').split('?')[0] ?? '').trim();
  const segments = withoutQuery.split('/').filter(Boolean).map(normalizeSegment);
  return segments.length ? `/${segments.join('/')}` : '/';
}

export function normalizeRoutePattern(rawUrl: unknown): string {
  const text = String(rawUrl || '').trim();
  if (!text) return '/';
  try {
    const parsed = new URL(text);
    const pathPart = normalizePathString(parsed.pathname);
    const rawHash = parsed.hash && parsed.hash !== '#' ? (parsed.hash.slice(1).split('?')[0] ?? '') : '';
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

export function canonicalizeToken(raw: unknown, fallback = 'UNKNOWN'): string {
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

function buildStateSuffixes(stateContext: StateContext | null | undefined): string[] {
  if (!stateContext || typeof stateContext !== 'object') return [];
  const suffixes: string[] = [];
  const activeTab = textOrEmpty(stateContext.activeTab ?? stateContext.active_tab ?? stateContext.tab).trim();
  const businessState = textOrEmpty(stateContext.businessState ?? stateContext.business_state ?? stateContext.state).trim();
  const dialog = textOrEmpty(stateContext.dialog ?? stateContext.dialog_label ?? stateContext.modal).trim();
  if (activeTab) suffixes.push(`TAB_${canonicalizeToken(activeTab, 'ACTIVE')}`);
  if (businessState) suffixes.push(`STATE_${canonicalizeToken(businessState, 'DEFAULT')}`);
  if (dialog) suffixes.push(`DLG_${canonicalizeToken(dialog, 'MODAL')}`);
  return suffixes;
}

export function canonicalizePageId(
  routePattern: unknown,
  moduleName = '',
  stateContext: StateContext | null | undefined = null,
): string {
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

function isQualifierPart(part: string): boolean {
  return part === 'ID' || part === 'UUID' || part === 'ROOT' || part.startsWith('TAB_') || part.startsWith('DLG_') || part.startsWith('STATE_');
}

export function canonicalizeFeatureId(
  moduleOrDomain: unknown,
  featureName: unknown,
  pageId = '',
): string {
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

function normalizeScopePath(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((part) => String(part ?? '').trim()).filter(Boolean).join('>');
  }
  return textOrEmpty(value).trim();
}

export function normalizeRowTemplate(selector: unknown): string {
  const raw = textOrEmpty(selector).trim();
  if (!raw) return '';
  return raw
    .replace(/(^|[\s>])(tr):nth-(of-type|child)\(\d+\)/gi, '$1$2:nth-$3(*)')
    .replace(/(\[role=["']?row["']?\]):nth-(of-type|child)\(\d+\)/gi, '$1:nth-$2(*)');
}

export function canonicalizeControlId(pageId: unknown, control: InventoryControlLike = {}): string {
  const role = String(control.role || control.tag || 'control').trim().toLowerCase();
  const inputType = String(control.input_type || '').trim().toLowerCase();
  const scope = control.in_dialog
    ? `dialog:${String(control.dialog_label || 'modal').trim().toLowerCase()}`
    : 'page';
  const frameScope = normalizeScopePath(control.frame_path) || String(control.frame_selector || '').trim();
  const shadowScope = normalizeScopePath(control.shadow_path);
  const selector = normalizeRowTemplate(control.selector);
  const field = String(control.field || control.name || '').trim();
  const clickTarget = String(control.click_target || '').trim();
  const label = String(control.label || control.name || '').trim();
  const identity = selector || field || clickTarget || `${role}:${label}`;
  const digest = shortHash(`${textOrEmpty(pageId)}|${frameScope}|${shadowScope}|${scope}|${role}|${inputType}|${identity}`, 12);
  return `ctrl-${digest}`;
}

function pickEarlier(a: string | undefined, b: string | undefined): string {
  if (!a) return b || '';
  if (!b) return a;
  return a.localeCompare(b) <= 0 ? a : b;
}

function pickLater(a: string | undefined, b: string | undefined): string {
  if (!a) return b || '';
  if (!b) return a;
  return a.localeCompare(b) >= 0 ? a : b;
}

export function mergePages(
  existing: InventoryPageLike | null | undefined,
  incoming: InventoryPageLike | null | undefined,
): InventoryPageLike {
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

function controlDedupKey(control: InventoryControlLike): string {
  if (control.control_id) return control.control_id;
  const pageId = String(control.page_id || '');
  const frameScope = normalizeScopePath(control.frame_path) || String(control.frame_selector || '').trim();
  const shadowScope = normalizeScopePath(control.shadow_path);
  const scope = control.in_dialog ? 'dialog' : 'page';
  const role = String(control.role || control.tag || '').trim().toLowerCase();
  const identity = normalizeRowTemplate(control.selector) || String(control.field || control.label || control.name || '').trim();
  return `${pageId}|${frameScope}|${shadowScope}|${scope}|${role}|${identity}`;
}

function pickPreferredTag(existingTag: unknown, incomingTag: unknown): string {
  const prev = String(existingTag || '').trim().toLowerCase();
  const next = String(incomingTag || '').trim().toLowerCase();
  if (HTML_TAGS.has(next)) return next;
  if (HTML_TAGS.has(prev)) return prev;
  return next || prev;
}

function pickPreferredKind(existingKind: unknown, incomingKind: unknown): string {
  if (incomingKind && incomingKind !== 'action') return String(incomingKind);
  return pickText(existingKind, incomingKind);
}

function pickNonEmptyLocator(existingLocator: unknown, incomingLocator: unknown): unknown {
  if (typeof incomingLocator === 'string' && incomingLocator.trim()) return incomingLocator;
  if (Array.isArray(incomingLocator) && incomingLocator.length > 0) return incomingLocator;
  if (incomingLocator && typeof incomingLocator === 'object' && Object.keys(incomingLocator).length > 0) {
    return incomingLocator;
  }
  return existingLocator || {};
}

function resolveMergedConstraints(
  existing: InventoryControlLike,
  incoming: InventoryControlLike,
  mergeConstraintFn: MergeConstraintFn | null,
): unknown {
  const prev = existing.constraints_meta || existing.constraints;
  const next = incoming.constraints_meta || incoming.constraints;
  if (typeof mergeConstraintFn === 'function') return mergeConstraintFn(prev, next);
  return incoming.constraints || existing.constraints || {};
}

export function mergeControlPair(
  existing: InventoryControlLike | null | undefined,
  incoming: InventoryControlLike | null | undefined,
  mergeConstraintFn: MergeConstraintFn | null = null,
): InventoryControlLike {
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

export function mergeControls(
  existingList: readonly InventoryControlLike[] | null | undefined,
  incomingList: readonly InventoryControlLike[] | null | undefined,
  mergeConstraintFn: MergeConstraintFn | null = null,
): InventoryControlLike[] {
  const map = new Map<string, InventoryControlLike>();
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

export function deduplicateControls(
  controls: readonly InventoryControlLike[] | null | undefined,
  mergeConstraintFn: MergeConstraintFn | null = null,
): InventoryControlLike[] {
  return mergeControls([], controls, mergeConstraintFn);
}
