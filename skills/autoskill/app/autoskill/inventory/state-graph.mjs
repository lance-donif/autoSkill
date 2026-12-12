// Record and query page, modal, and tab state transitions in SQLite.
import { createHash } from 'node:crypto';
import { init, now, rows, withConnection } from '../database.mjs';
import { workspace } from '../paths.mjs';
import { canonicalizePageId, normalizeRoutePattern } from './deduplicate.mjs';

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function hydrateTransition(row) {
  if (!row) return null;
  const out = {
    ...row,
    condition: parseJson(row.condition_json, {}),
  };
  Reflect.deleteProperty(out, 'condition_json');
  return out;
}

function resolvePageId(pageId, rawUrl, moduleName = '') {
  if (pageId) return String(pageId).trim();
  if (rawUrl) return canonicalizePageId(normalizeRoutePattern(rawUrl), moduleName);
  return '';
}

function canonicalTransitionId(fromPageId, toPageId, triggerControlId, action, label) {
  const key = `${fromPageId}|${toPageId}|${triggerControlId}|${action}|${label}`;
  return `trn-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

export function recordTransition(projectId, transition = {}, opts = {}) {
  const cleanProjectId = String(projectId || '').trim();
  if (!cleanProjectId) throw new Error('projectId is required');
  const fromPageId = resolvePageId(transition.from_page_id, transition.from_url, opts.module);
  const toPageId = resolvePageId(transition.to_page_id, transition.to_url, opts.module);
  if (!fromPageId || !toPageId) {
    throw new Error('from_page_id/from_url and to_page_id/to_url are required');
  }

  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();
  const triggerControlId = String(transition.trigger_control_id || '').trim();
  const action = String(transition.action || 'click').trim().toLowerCase();
  const label = String(transition.label || '').trim();
  const condition = transition.condition && typeof transition.condition === 'object' ? transition.condition : {};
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

export function getStateGraph(projectId, opts = {}) {
  const root = opts.root || workspace();
  init(root);
  const pageRows = rows(
    'SELECT page_id, route_pattern, sample_url, title, module, status FROM inventory_pages WHERE project_id = ? ORDER BY page_id ASC',
    [projectId],
    root,
  );

  const clauses = ['project_id = ?'];
  const args = [projectId];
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
  for (const edge of edges) {
    if (!nodeMap.has(edge.from_page_id)) {
      nodeMap.set(edge.from_page_id, { page_id: edge.from_page_id, route_pattern: '', title: '', module: '', status: 'inferred' });
    }
    if (!nodeMap.has(edge.to_page_id)) {
      nodeMap.set(edge.to_page_id, { page_id: edge.to_page_id, route_pattern: '', title: '', module: '', status: 'inferred' });
    }
  }

  const adjacency = {};
  for (const edge of edges) {
    if (!adjacency[edge.from_page_id]) adjacency[edge.from_page_id] = [];
    adjacency[edge.from_page_id].push(edge);
  }

  const nodes = [...nodeMap.values()];
  return {
    project_id: projectId,
    nodes,
    edges,
    adjacency,
    summary: {
      node_count: nodes.length,
      edge_count: edges.length,
    },
  };
}
