// Record and query page, modal, tab, and business-state transitions in SQLite.
import { createHash } from 'node:crypto';
import { init, now, rows, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import { parseInventoryJson } from './catalog.mjs';
import { InventoryError } from './constraints.mjs';
import { canonicalizePageId, normalizeRoutePattern } from './deduplicate.mjs';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireProjectId(projectId) {
  const clean = String(projectId || '').trim();
  if (!clean) {
    throw new InventoryError('INVALID_PROJECT_ID', 'projectId is required');
  }
  return clean;
}

function hydrateTransition(row) {
  if (!row) return null;
  const out = {
    ...row,
    condition: parseInventoryJson(row.condition_json, {}, `transition:${row.transition_id}:condition`),
  };
  Reflect.deleteProperty(out, 'condition_json');
  return out;
}

function hydratePageNode(row) {
  const metadata = parseInventoryJson(row.metadata, {}, `page:${row.page_id}:metadata`);
  return {
    page_id: row.page_id,
    route_pattern: row.route_pattern,
    sample_url: row.sample_url,
    title: row.title,
    module: row.module,
    status: row.status,
    state_kind: metadata.state_kind || 'page',
    active_tab: metadata.active_tab || '',
    business_state: metadata.business_state || '',
    dialog_label: metadata.dialog_label || '',
    metadata,
  };
}

function resolvePageId(pageId, rawUrl, moduleName = '', stateContext = null) {
  if (pageId) return String(pageId).trim();
  if (rawUrl) return canonicalizePageId(normalizeRoutePattern(rawUrl), moduleName, stateContext);
  return '';
}

function extractTransitionState(transition, prefix) {
  const rawState = transition[`${prefix}_state`];
  if (isPlainObject(rawState)) return rawState;
  return {
    activeTab: transition[`${prefix}_tab`],
    businessState: transition[`${prefix}_business_state`] ?? rawState,
    dialog: transition[`${prefix}_dialog`],
  };
}

function canonicalTransitionId(fromPageId, toPageId, triggerControlId, action, label) {
  const key = `${fromPageId}|${toPageId}|${triggerControlId}|${action}|${label}`;
  return `trn-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

export function recordTransition(projectId, transition = {}, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  if (!isPlainObject(transition)) {
    throw new InventoryError('INVALID_TRANSITION_RECORD', 'transition must be a plain object');
  }
  const fromState = extractTransitionState(transition, 'from');
  const toState = extractTransitionState(transition, 'to');
  const fromPageId = resolvePageId(transition.from_page_id ?? transition.from, transition.from_url, opts.module, fromState);
  const toPageId = resolvePageId(transition.to_page_id ?? transition.to, transition.to_url, opts.module, toState);
  if (!fromPageId || !toPageId) {
    throw new InventoryError('INVALID_TRANSITION_ENDPOINTS', 'from_page_id/from_url and to_page_id/to_url are required');
  }

  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();
  const triggerControlId = String(transition.trigger_control_id || '').trim();
  const action = String(transition.action || transition.event || 'click').trim().toLowerCase();
  const label = String(transition.label || '').trim();
  const condition = isPlainObject(transition.condition) ? transition.condition : {};
  const transitionId = transition.transition_id || canonicalTransitionId(
    fromPageId,
    toPageId,
    triggerControlId,
    action,
    label,
  );

  return withConnection((connection) => {
    connection.prepare(`
      INSERT INTO inventory_transitions (
        project_id, transition_id, from_page_id, to_page_id, trigger_control_id,
        action, label, condition_json, observed_count, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(project_id, transition_id) DO UPDATE SET
        trigger_control_id = CASE WHEN excluded.trigger_control_id != '' THEN excluded.trigger_control_id ELSE inventory_transitions.trigger_control_id END,
        label = CASE WHEN excluded.label != '' THEN excluded.label ELSE inventory_transitions.label END,
        condition_json = excluded.condition_json,
        observed_count = inventory_transitions.observed_count + 1,
        last_seen_at = excluded.last_seen_at
    `).run(
      cleanProjectId,
      transitionId,
      fromPageId,
      toPageId,
      triggerControlId,
      action,
      label,
      JSON.stringify(condition),
      stamp,
    );
    return hydrateTransition(connection.prepare(
      'SELECT * FROM inventory_transitions WHERE project_id = ? AND transition_id = ?',
    ).get(cleanProjectId, transitionId));
  }, { root });
}

function makeInferredNode(pageId) {
  return {
    page_id: pageId,
    route_pattern: '',
    title: '',
    module: '',
    status: 'inferred',
    state_kind: 'inferred',
    metadata: {},
  };
}

export function getStateGraph(projectId, opts = {}) {
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const pageRows = rows(
    'SELECT page_id, route_pattern, sample_url, title, module, status, metadata FROM inventory_pages WHERE project_id = ? ORDER BY page_id ASC',
    [cleanProjectId],
    root,
  ).map(hydratePageNode);

  const clauses = ['project_id = ?'];
  const args = [cleanProjectId];
  if (opts.fromPageId) {
    clauses.push('from_page_id = ?');
    args.push(opts.fromPageId);
  }
  if (opts.toPageId) {
    clauses.push('to_page_id = ?');
    args.push(opts.toPageId);
  }
  const edges = rows(
    `SELECT * FROM inventory_transitions WHERE ${clauses.join(' AND ')} ORDER BY observed_count DESC, transition_id ASC`,
    args,
    root,
  ).map(hydrateTransition);

  const nodeMap = new Map();
  for (const page of pageRows) nodeMap.set(page.page_id, page);
  const adjacency = {};
  for (const edge of edges) {
    if (!nodeMap.has(edge.from_page_id)) nodeMap.set(edge.from_page_id, makeInferredNode(edge.from_page_id));
    if (!nodeMap.has(edge.to_page_id)) nodeMap.set(edge.to_page_id, makeInferredNode(edge.to_page_id));
    if (!adjacency[edge.from_page_id]) adjacency[edge.from_page_id] = [];
    adjacency[edge.from_page_id].push(edge);
  }

  const nodes = [...nodeMap.values()];
  return {
    project_id: cleanProjectId,
    nodes,
    edges,
    transitions: edges,
    adjacency,
    summary: {
      node_count: nodes.length,
      edge_count: edges.length,
    },
  };
}
