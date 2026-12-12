// Track page, menu, tab, and modal transitions and build deduplicated state-graph edges.
import { sha256 } from '../files.mjs';
import { normalizeDynamicRoute } from '../page-scope.mjs';

export const TRANSITION_KINDS = Object.freeze([
  'navigation',
  'menu',
  'tab',
  'modal',
  'drawer',
  'form',
  'action',
]);

export function inferTransitionKind(event = {}) {
  if (event.kind && TRANSITION_KINDS.includes(event.kind)) return event.kind;
  const role = String(event.trigger?.role || event.role || '').trim().toLowerCase();
  if (role === 'tab') return 'tab';
  if (role === 'menuitem' || role === 'menuitemcheckbox' || role === 'menuitemradio') return 'menu';
  if (event.toState?.activeDialog && event.toState.activeDialog !== event.fromState?.activeDialog) return 'modal';
  if (event.toState?.drawer && event.toState.drawer !== event.fromState?.drawer) return 'drawer';
  if (event.toState?.activeTab && event.toState.activeTab !== event.fromState?.activeTab) return 'tab';
  if (event.fromUrl && event.toUrl && event.fromUrl !== event.toUrl) return 'navigation';
  return 'action';
}

function normalizeTrigger(event) {
  const raw = event.trigger && typeof event.trigger === 'object' ? event.trigger : {};
  return {
    name: String(raw.name || event.label || '').trim(),
    role: String(raw.role || event.role || '').trim().toLowerCase(),
    href: String(raw.href || '').trim(),
    ref: String(raw.ref || event.ref || '').trim(),
  };
}

export function recordExplorationTransition(transitions, event = {}) {
  const fromUrl = String(event.fromUrl || event.from_url || '').trim();
  const toUrl = String(event.toUrl || event.to_url || '').trim();
  const fromPattern = event.fromPattern || (fromUrl ? normalizeDynamicRoute(fromUrl) : '');
  const toPattern = event.toPattern || (toUrl ? normalizeDynamicRoute(toUrl) : '');
  const fromFingerprint = String(event.fromFingerprint || event.from_fingerprint || '').trim();
  const toFingerprint = String(event.toFingerprint || event.to_fingerprint || '').trim();
  const kind = inferTransitionKind({ ...event, fromUrl, toUrl });
  const trigger = normalizeTrigger(event);
  const blocked = Boolean(event.blocked);
  const timestamp = event.timestamp || new Date().toISOString();

  const idSeed = `${fromFingerprint || fromPattern}|${toFingerprint || toPattern}|${kind}|${trigger.role}|${trigger.name}|${blocked}`;
  const entry = {
    id: `tr_${sha256(idSeed).slice(0, 12)}`,
    kind,
    fromUrl,
    toUrl,
    fromPattern,
    toPattern,
    fromFingerprint,
    toFingerprint,
    trigger,
    blocked,
    reason: String(event.reason || '').trim(),
    timestamp,
  };

  if (Array.isArray(transitions)) {
    transitions.push(entry);
  }
  return entry;
}

export function buildTransitionEdges(transitions = []) {
  const edgeMap = new Map();
  for (const item of Array.isArray(transitions) ? transitions : []) {
    if (!item || typeof item !== 'object') continue;
    const from = item.fromFingerprint || item.fromPattern || item.fromUrl || 'unknown';
    const to = item.toFingerprint || item.toPattern || item.toUrl || (item.blocked ? 'blocked' : 'unknown');
    const kind = item.kind || 'action';
    const triggerLabel = item.trigger?.name || item.trigger?.href || '';
    const key = `${from}=>${to}::${kind}::${triggerLabel}::${Boolean(item.blocked)}`;

    const existing = edgeMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastSeenAt = item.timestamp || existing.lastSeenAt;
      continue;
    }

    edgeMap.set(key, {
      id: item.id || `tr_${sha256(key).slice(0, 12)}`,
      from,
      to,
      fromPattern: item.fromPattern || '',
      toPattern: item.toPattern || '',
      kind,
      trigger: item.trigger || { name: '', role: '', href: '', ref: '' },
      blocked: Boolean(item.blocked),
      reason: item.reason || '',
      count: 1,
      firstSeenAt: item.timestamp || '',
      lastSeenAt: item.timestamp || '',
    });
  }
  return [...edgeMap.values()];
}

export function buildStateGraph(transitions = [], nodesMap = {}) {
  const edges = buildTransitionEdges(transitions);
  const nodes = {};
  if (nodesMap instanceof Map) {
    for (const [key, value] of nodesMap.entries()) nodes[key] = value;
  } else if (nodesMap && typeof nodesMap === 'object') {
    for (const [key, value] of Object.entries(nodesMap)) nodes[key] = value;
  }

  for (const edge of edges) {
    if (edge.from && edge.from !== 'unknown' && !nodes[edge.from]) {
      nodes[edge.from] = { fingerprint: edge.from, routePattern: edge.fromPattern };
    }
    if (edge.to && edge.to !== 'unknown' && edge.to !== 'blocked' && !nodes[edge.to]) {
      nodes[edge.to] = { fingerprint: edge.to, routePattern: edge.toPattern };
    }
  }

  return {
    nodes: Object.values(nodes),
    edges,
    summary: {
      nodeCount: Object.keys(nodes).length,
      edgeCount: edges.length,
      blockedEdgeCount: edges.filter((edge) => edge.blocked).length,
    },
  };
}
