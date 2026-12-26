// Shared execution state-tree helpers: node kinds, entry actions, cycle guards, and ancestor chains.
import { textOrEmpty } from '../core/text.mts';
import { init, rows, withConnection } from '../database.mts';
import { isRecord } from '../files.mts';
import { workspace } from '../paths.mts';
import { requireProjectId } from './shared.mts';

export const NODE_KINDS = Object.freeze({
  ENTRY: 'entry',
  AUTH: 'auth',
  PAGE: 'page',
  TAB: 'tab',
  MODAL: 'modal',
  DRAWER: 'drawer',
} as const);

export type NodeKind = (typeof NODE_KINDS)[keyof typeof NODE_KINDS];

const NODE_KIND_SET: ReadonlySet<string> = new Set(Object.values(NODE_KINDS));
export const MAX_STATE_TREE_DEPTH = 32;

export interface EntryAction {
  action: string;
  locator: string;
  display_name: string;
  value?: string;
  url?: string;
}

export interface AncestorNode {
  node_id: string;
  node_kind: NodeKind;
  parent_page_id: string;
  route_pattern: string;
  sample_url: string;
  label: string;
  entry_actions: EntryAction[];
}

export interface AncestorChainResult {
  nodes: AncestorNode[];
  entry_actions: Array<EntryAction & { node_id: string; node_label: string }>;
  cycle_detected: boolean;
}

interface SqliteStatementLike {
  get(...params: unknown[]): unknown;
  all?(...params: unknown[]): unknown[];
}

interface SqliteConnectionLike {
  prepare(sql: string): SqliteStatementLike;
}

export function normalizeNodeKind(raw: unknown, fallback: NodeKind = NODE_KINDS.PAGE): NodeKind {
  const clean = textOrEmpty(raw).trim().toLowerCase();
  if (clean === 'dialog') return NODE_KINDS.MODAL;
  if (NODE_KIND_SET.has(clean)) return clean as NodeKind;
  return fallback;
}

export function isAuthRoutePattern(routeOrUrl: unknown): boolean {
  const raw = textOrEmpty(routeOrUrl).trim();
  if (!raw) return false;
  return /(?:^|[/#])(?:login|signin|sign-in|auth|passport|sso)(?:$|[/?#._-])/i.test(raw);
}

export function normalizeEntryAction(raw: unknown): EntryAction | null {
  if (!isRecord(raw)) return null;
  const action = textOrEmpty(raw.action).trim().toLowerCase();
  if (!action) return null;
  const rawLocator = raw.locator ?? raw.selector ?? raw.target ?? raw.url ?? '';
  const locator = typeof rawLocator === 'string'
    ? rawLocator.trim()
    : (isRecord(rawLocator)
      ? textOrEmpty(rawLocator.value ?? rawLocator.name ?? rawLocator.selector ?? JSON.stringify(rawLocator)).trim()
      : textOrEmpty(rawLocator).trim());
  const rawDisplay = textOrEmpty(raw.display_name ?? raw.label ?? raw.name).trim();
  const display_name = rawDisplay || locator || action;
  const out: EntryAction = { action, locator, display_name };
  if (typeof raw.value === 'string') out.value = raw.value;
  if (typeof raw.url === 'string' && raw.url.trim()) out.url = raw.url.trim();
  return out;
}

export function normalizeEntryActions(raw: unknown): EntryAction[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: EntryAction[] = [];
  for (const item of list) {
    const norm = normalizeEntryAction(item);
    if (norm) out.push(norm);
  }
  return out;
}

export function wouldCreateParentCycle(
  connection: SqliteConnectionLike,
  projectId: string,
  pageId: string,
  parentPageId: string,
): boolean {
  const cleanPage = textOrEmpty(pageId).trim();
  const cleanParent = textOrEmpty(parentPageId).trim();
  if (!cleanParent) return false;
  if (!cleanPage || cleanPage === cleanParent) return true;
  const stmt = connection.prepare(
    'SELECT parent_page_id FROM inventory_pages WHERE project_id = ? AND page_id = ?',
  );
  const visited = new Set<string>([cleanPage]);
  let cursor = cleanParent;
  let depthExhausted = true;
  for (let depth = 0; depth < MAX_STATE_TREE_DEPTH && cursor; depth += 1) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    const row = stmt.get(projectId, cursor);
    if (!isRecord(row)) {
      depthExhausted = false;
      break;
    }
    cursor = textOrEmpty(row.parent_page_id).trim();
  }
  return depthExhausted && Boolean(cursor);
}

export function findReusableStateNode(
  connection: SqliteConnectionLike,
  projectId: string,
  routePattern: string,
  nodeKind: NodeKind,
  stateHash: string,
): string | null {
  const cleanHash = textOrEmpty(stateHash).trim();
  const cleanRoute = textOrEmpty(routePattern).trim();
  if (!cleanHash || !cleanRoute) return null;
  const row = connection.prepare(
    `SELECT page_id FROM inventory_pages
     WHERE project_id = ? AND route_pattern = ? AND node_kind = ? AND state_hash = ?
     ORDER BY first_seen_at ASC, page_id ASC LIMIT 1`,
  ).get(projectId, cleanRoute, nodeKind, cleanHash);
  if (!isRecord(row)) return null;
  const matched = textOrEmpty(row.page_id).trim();
  return matched || null;
}

export function collectAncestorEntryChain(
  projectId: unknown,
  anchorNodeId: unknown,
  { root = workspace() }: { root?: string } = {},
): AncestorChainResult {
  const cleanAnchor = textOrEmpty(anchorNodeId).trim();
  if (!cleanAnchor) return { nodes: [], entry_actions: [], cycle_detected: false };
  const cleanProjectId = requireProjectId(projectId);
  init(root);
  return withConnection((connection) => {
    const stmt = connection.prepare(
      `SELECT page_id, node_kind, parent_page_id, route_pattern, sample_url, title, entry_actions_json
       FROM inventory_pages WHERE project_id = ? AND page_id = ?`,
    );
    const reversed: AncestorNode[] = [];
    const visited = new Set<string>();
    let cursor = cleanAnchor;
    let cycleDetected = false;
    for (let depth = 0; depth < MAX_STATE_TREE_DEPTH && cursor; depth += 1) {
      if (visited.has(cursor)) {
        cycleDetected = true;
        break;
      }
      visited.add(cursor);
      const raw = stmt.get(cleanProjectId, cursor);
      if (!isRecord(raw)) break;
      const nodeId = textOrEmpty(raw.page_id).trim();
      const parentId = textOrEmpty(raw.parent_page_id).trim();
      const routePattern = textOrEmpty(raw.route_pattern).trim();
      const label = textOrEmpty(raw.title).trim() || routePattern || nodeId;
      reversed.push({
        node_id: nodeId,
        node_kind: normalizeNodeKind(raw.node_kind, NODE_KINDS.PAGE),
        parent_page_id: parentId,
        route_pattern: routePattern,
        sample_url: textOrEmpty(raw.sample_url).trim(),
        label,
        entry_actions: normalizeEntryActions(raw.entry_actions_json),
      });
      cursor = parentId;
    }
    const nodes = reversed.reverse();
    const entry_actions: Array<EntryAction & { node_id: string; node_label: string }> = [];
    for (const node of nodes) {
      for (const act of node.entry_actions) {
        entry_actions.push({
          ...act,
          node_id: node.node_id,
          node_label: node.label,
        });
      }
    }
    return { nodes, entry_actions, cycle_detected: cycleDetected };
  }, { root, readOnly: true });
}

export function countDownstreamAnchoredCases(
  projectId: unknown,
  nodeId: unknown,
  { root = workspace() }: { root?: string } = {},
): number {
  const cleanNodeId = textOrEmpty(nodeId).trim();
  if (!cleanNodeId) return 0;
  const cleanProjectId = requireProjectId(projectId);
  init(root);
  const pageRows = rows(
    'SELECT page_id, parent_page_id FROM inventory_pages WHERE project_id = ?',
    [cleanProjectId],
    root,
  );
  const childrenByParent = new Map<string, string[]>();
  for (const row of pageRows) {
    const pid = textOrEmpty(row.page_id).trim();
    const parent = textOrEmpty(row.parent_page_id).trim();
    if (!pid || !parent) continue;
    const list = childrenByParent.get(parent) ?? [];
    list.push(pid);
    childrenByParent.set(parent, list);
  }
  const subtree = new Set<string>([cleanNodeId]);
  const queue = [cleanNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!subtree.has(child)) {
        subtree.add(child);
        queue.push(child);
      }
    }
  }
  const caseRows = rows(
    "SELECT anchor_node_id FROM cases WHERE project_id = ? AND archived_at IS NULL AND anchor_node_id != ''",
    [cleanProjectId],
    root,
  );
  let count = 0;
  for (const row of caseRows) {
    if (subtree.has(textOrEmpty(row.anchor_node_id).trim())) count += 1;
  }
  return count;
}
