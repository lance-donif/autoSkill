// Deterministic page and UI-state fingerprinting for collapsing duplicate exploration states.
import { sha256, stableJson } from '../files.mjs';
import { extractRoutePatternInfo, normalizeDynamicRoute } from '../page-scope.mjs';

const SNAPSHOT_CONTROL_RE = /^\s*-\s+([\w-]+)(?:\s+"((?:\\.|[^"\\])*)")?/;
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'option',
  'treeitem',
  'slider',
  'spinbutton',
]);

function normalizeTextToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?)?\b/g, ':date')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, ':id')
    .replace(/\b\d{2,}\b/g, ':num')
    .slice(0, 80);
}

function parseSnapshotControls(snapshot) {
  if (typeof snapshot !== 'string' || !snapshot.trim()) return [];
  const controls = [];
  for (const line of snapshot.split('\n')) {
    const match = SNAPSHOT_CONTROL_RE.exec(line);
    if (!match) continue;
    const role = match[1].toLowerCase();
    if (!INTERACTIVE_ROLES.has(role)) continue;
    const name = (match[2] || '').replaceAll('\\"', '"');
    controls.push({ role, name });
  }
  return controls;
}

function formatControlToken(control) {
  if (typeof control === 'string') {
    const token = normalizeTextToken(control);
    return token ? `control:${token}` : '';
  }
  if (!control || typeof control !== 'object') return '';
  const role = String(control.role || control.tag || 'control').trim().toLowerCase();
  const name = normalizeTextToken(control.name || control.label || control.text || '');
  const stateParts = [];
  if (control.selected || control.ariaSelected) stateParts.push('selected');
  if (control.expanded || control.ariaExpanded) stateParts.push('expanded');
  if (control.disabled) stateParts.push('disabled');
  const suffix = stateParts.length ? `[${stateParts.join(',')}]` : '';
  return `${role}:${name}${suffix}`;
}

export function normalizeControlSignature(controls, snapshot = '') {
  const source = Array.isArray(controls) && controls.length > 0
    ? controls
    : parseSnapshotControls(snapshot);
  const tokens = new Set();
  for (const item of source) {
    const token = formatControlToken(item);
    if (token) tokens.add(token);
  }
  return [...tokens].sort();
}

export function computeStateSignature(state = {}) {
  const parts = [];
  const dialog = normalizeTextToken(state.activeDialog ?? state.dialog ?? state.modal ?? '');
  if (dialog) parts.push(`dialog=${dialog}`);

  const activeTabs = Array.isArray(state.activeTabs)
    ? state.activeTabs.map(normalizeTextToken).filter(Boolean).sort()
    : [];
  const singleTab = normalizeTextToken(state.activeTab ?? state.tab ?? '');
  if (singleTab && !activeTabs.includes(singleTab)) activeTabs.push(singleTab);
  if (activeTabs.length > 0) parts.push(`tab=${activeTabs.sort().join(',')}`);

  const menu = normalizeTextToken(state.activeMenu ?? state.menu ?? '');
  if (menu) parts.push(`menu=${menu}`);

  const drawer = normalizeTextToken(state.drawer ?? state.activeDrawer ?? '');
  if (drawer) parts.push(`drawer=${drawer}`);

  const viewMode = normalizeTextToken(state.viewMode ?? '');
  if (viewMode) parts.push(`view=${viewMode}`);

  return parts.length > 0 ? parts.join('|') : 'base';
}

export function computeControlHash(controls, snapshot = '') {
  const normalized = normalizeControlSignature(controls, snapshot);
  return sha256(stableJson(normalized)).slice(0, 16);
}

export function computePageFingerprint(input = {}) {
  const rawTarget = input.url || input.route || '';
  const routeInfo = extractRoutePatternInfo(rawTarget);
  const routePattern = input.routePattern || routeInfo.pattern || normalizeDynamicRoute(rawTarget) || '/';
  const stateSignature = computeStateSignature(input);
  const controlTokens = normalizeControlSignature(input.controls ?? input.actions, input.snapshot);
  const controlHash = sha256(stableJson(controlTokens)).slice(0, 16);
  const digest = sha256(stableJson({
    routePattern,
    stateSignature,
    controlHash,
  })).slice(0, 16);

  return {
    fingerprint: `fp_${digest}`,
    origin: routeInfo.origin,
    route: routeInfo.route || '/',
    routePattern,
    isDynamic: routeInfo.isDynamic,
    stateSignature,
    controlHash,
    controlCount: controlTokens.length,
  };
}

function resolveFingerprint(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.fingerprint === 'string') {
    return value.fingerprint;
  }
  return computePageFingerprint(value).fingerprint;
}

export function isSamePageState(left, right) {
  const leftFp = resolveFingerprint(left);
  const rightFp = resolveFingerprint(right);
  return Boolean(leftFp) && leftFp === rightFp;
}
