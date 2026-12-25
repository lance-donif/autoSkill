// Record and query page, modal, tab, and business-state transitions in SQLite.
import { textOrEmpty } from '../core/text.mts';
import { init, now, rows, withConnection } from '../database.mts';
import { isRecord } from '../files.mts';
import { workspace } from '../paths.mts';
import { parseInventoryJson } from './catalog.mts';
import { InventoryError } from './constraints.mts';
import { canonicalizePageId, normalizeRoutePattern, type StateContext } from './deduplicate.mts';
import { requireProjectId, transitionId as makeTransitionId } from './shared.mts';
import { NODE_KINDS, normalizeEntryActions, normalizeNodeKind, type EntryAction, type NodeKind } from './state-tree.mts';

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

export interface TransitionRecord {
  project_id?: string;
  transition_id?: string;
  from_page_id?: string;
  to_page_id?: string;
  trigger_control_id?: string;
  action?: string;
  label?: string;
  condition?: Record<string, unknown>;
  observed_count?: number;
  last_seen_at?: string;
  [key: string]: unknown;
}

export interface TransitionInput {
  from_page_id?: unknown;
  from?: unknown;
  from_url?: unknown;
  to_page_id?: unknown;
  to?: unknown;
  to_url?: unknown;
  trigger_control_id?: unknown;
  action?: unknown;
  event?: unknown;
  label?: unknown;
  condition?: unknown;
  transition_id?: unknown;
  [key: string]: unknown;
}

export interface StateGraphNode {
  page_id: string;
  route_pattern: string;
  sample_url?: string;
  title: string;
  module: string;
  status: string;
  state_kind: string;
  node_kind?: NodeKind;
  parent_page_id?: string;
  entry_actions?: EntryAction[];
  active_tab?: string;
  business_state?: string;
  dialog_label?: string;
  metadata: Record<string, unknown>;
}

export interface RecordTransitionOptions {
  root?: string;
  module?: string;
  timestamp?: string;
}

export interface GetStateGraphOptions {
  root?: string;
  fromPageId?: string;
  toPageId?: string;
}

export interface StateGraphResult {
  project_id: string;
  nodes: StateGraphNode[];
  edges: TransitionRecord[];
  transitions: TransitionRecord[];
  adjacency: Record<string, TransitionRecord[]>;
  summary: {
    node_count: number;
    edge_count: number;
  };
}

function hydrateTransition(row: Record<string, unknown> | null | undefined): TransitionRecord | null {
  if (!row) return null;
  const out: TransitionRecord = {
    ...row,
    condition: parseInventoryJson(
      row.condition_json,
      {},
      `transition:${textOrEmpty(row.transition_id)}:condition`,
    ) as Record<string, unknown>,
  };
  Reflect.deleteProperty(out, 'condition_json');
  return out;
}

function hydratePageNode(row: Record<string, unknown>): StateGraphNode {
  const metadata = parseInventoryJson(
    row.metadata,
    {},
    `page:${textOrEmpty(row.page_id)}:metadata`,
  ) as Record<string, unknown>;
  return {
    page_id: textOrEmpty(row.page_id),
    route_pattern: textOrEmpty(row.route_pattern),
    sample_url: textOrEmpty(row.sample_url),
    title: textOrEmpty(row.title),
    module: textOrEmpty(row.module),
    status: textOrEmpty(row.status),
    state_kind: String(metadata.state_kind || 'page'),
    node_kind: normalizeNodeKind(row.node_kind ?? metadata.node_kind ?? metadata.state_kind, NODE_KINDS.PAGE),
    parent_page_id: textOrEmpty(row.parent_page_id ?? metadata.parent_page_id).trim(),
    entry_actions: normalizeEntryActions(row.entry_actions_json ?? metadata.entry_actions),
    active_tab: String(metadata.active_tab || ''),
    business_state: String(metadata.business_state || ''),
    dialog_label: String(metadata.dialog_label || ''),
    metadata,
  };
}

function resolvePageId(
  pageId: unknown,
  rawUrl: unknown,
  moduleName = '',
  stateContext: StateContext | null = null,
): string {
  if (pageId) return String(pageId).trim();
  if (rawUrl) return canonicalizePageId(normalizeRoutePattern(rawUrl), moduleName, stateContext);
  return '';
}

function extractTransitionState(transition: Record<string, unknown>, prefix: 'from' | 'to'): StateContext {
  const rawState = transition[`${prefix}_state`];
  if (isRecord(rawState)) return rawState as StateContext;
  return {
    activeTab: transition[`${prefix}_tab`],
    businessState: transition[`${prefix}_business_state`] ?? rawState,
    dialog: transition[`${prefix}_dialog`],
  };
}

function canonicalTransitionId(
  fromPageId: string,
  toPageId: string,
  triggerControlId: string,
  action: string,
  label: string,
): string {
  const key = `${fromPageId}|${toPageId}|${triggerControlId}|${action}|${label}`;
  return makeTransitionId(key);
}

export function recordTransition(
  projectId: unknown,
  transition: TransitionInput = {},
  opts: RecordTransitionOptions = {},
): TransitionRecord | null {
  const cleanProjectId = requireProjectId(projectId);
  if (!isRecord(transition)) {
    throw new InventoryError('INVALID_TRANSITION_RECORD', 'transition must be a plain object');
  }
  const t = transition as Record<string, unknown>;
  const fromState = extractTransitionState(t, 'from');
  const toState = extractTransitionState(t, 'to');
  const fromPageId = resolvePageId(t.from_page_id ?? t.from, t.from_url, opts.module, fromState);
  const toPageId = resolvePageId(t.to_page_id ?? t.to, t.to_url, opts.module, toState);
  if (!fromPageId || !toPageId) {
    throw new InventoryError('INVALID_TRANSITION_ENDPOINTS', 'from_page_id/from_url and to_page_id/to_url are required');
  }

  const root = opts.root || workspace();
  init(root);
  const stamp = opts.timestamp || now();
  const triggerControlId = String(t.trigger_control_id || '').trim();
  const action = String(t.action || t.event || 'click').trim().toLowerCase();
  const label = String(t.label || '').trim();
  const condition = isRecord(t.condition) ? t.condition : {};
  const transitionId = String(t.transition_id || canonicalTransitionId(
    fromPageId,
    toPageId,
    triggerControlId,
    action,
    label,
  ));

  return withConnection((connection: SqliteConnection) => {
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
    ).get(cleanProjectId, transitionId) as Record<string, unknown> | undefined);
  }, { root });
}

function makeInferredNode(pageId: string): StateGraphNode {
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

export function getStateGraph(projectId: unknown, opts: GetStateGraphOptions = {}): StateGraphResult {
  const cleanProjectId = requireProjectId(projectId);
  const root = opts.root || workspace();
  init(root);
  const pageRows = (rows(
    'SELECT page_id, route_pattern, sample_url, title, module, status, node_kind, parent_page_id, entry_actions_json, metadata FROM inventory_pages WHERE project_id = ? ORDER BY page_id ASC',
    [cleanProjectId] as never[],
    root,
  ) as Record<string, unknown>[]).map(hydratePageNode);

  const clauses: string[] = ['project_id = ?'];
  const args: unknown[] = [cleanProjectId];
  if (opts.fromPageId) {
    clauses.push('from_page_id = ?');
    args.push(opts.fromPageId);
  }
  if (opts.toPageId) {
    clauses.push('to_page_id = ?');
    args.push(opts.toPageId);
  }
  const edges = (rows(
    `SELECT * FROM inventory_transitions WHERE ${clauses.join(' AND ')} ORDER BY observed_count DESC, transition_id ASC`,
    args as never[],
    root,
  ) as Record<string, unknown>[])
    .map(hydrateTransition)
    .filter((edge): edge is TransitionRecord => edge !== null);

  const nodeMap = new Map<string, StateGraphNode>();
  for (const page of pageRows) {
    nodeMap.set(page.page_id, page);
  }
  const adjacency: Record<string, TransitionRecord[]> = {};
  for (const edge of edges) {
    const fromId = String(edge.from_page_id ?? '');
    const toId = String(edge.to_page_id ?? '');
    if (!nodeMap.has(fromId)) nodeMap.set(fromId, makeInferredNode(fromId));
    if (!nodeMap.has(toId)) nodeMap.set(toId, makeInferredNode(toId));
    const bucket = adjacency[fromId] ?? (adjacency[fromId] = []);
    bucket.push(edge);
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
