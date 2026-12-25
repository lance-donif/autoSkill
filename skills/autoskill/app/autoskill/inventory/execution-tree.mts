// Read-only execution path tree: shared state nodes + leaf cases + Radix fallback for legacy unanchored cases.
import { textOrEmpty } from '../core/text.mts';
import { init, rows } from '../database.mts';
import { isRecord, shortSha256 } from '../files.mts';
import { workspace } from '../paths.mts';
import * as projects from '../projects.mts';
import { POSITIVE_UI_LOGIN_KEY } from '../case-key.mts';
import { normalizeRoutePattern } from './deduplicate.mts';
import { requireProjectId } from './shared.mts';
import {
  NODE_KINDS,
  normalizeEntryActions,
  normalizeNodeKind,
  type EntryAction,
  type NodeKind,
} from './state-tree.mts';

export interface ExecutionTreeCaseLeaf {
  case_id: string;
  title: string;
  kind: string;
  module: string;
  revision: number;
  case_key: string;
  anchor_node_id: string;
  depends_on: string[];
  is_login: boolean;
}

export interface ExecutionTreeNode {
  node_id: string;
  node_kind: NodeKind | 'radix' | 'unanchored';
  label: string;
  route_pattern: string;
  parent_page_id: string;
  entry_actions: EntryAction[];
  reused_by_count: number;
  own_case_count: number;
  children: ExecutionTreeNode[];
  cases: ExecutionTreeCaseLeaf[];
}

export interface ExecutionTreeResult {
  project_id: string;
  tree: ExecutionTreeNode[];
  case_node_map: Record<string, string>;
  summary: {
    total_nodes: number;
    total_cases: number;
    anchored_cases: number;
    radix_grouped_cases: number;
    unanchored_cases: number;
  };
}

interface CaseLike {
  id?: unknown;
  title?: unknown;
  kind?: unknown;
  module?: unknown;
  revision?: unknown;
  path?: unknown;
  method?: unknown;
  extensions?: Record<string, unknown>;
}

interface RadixTrieNode {
  segment: string;
  label: string;
  routePattern: string;
  entryAction: EntryAction | null;
  children: Map<string, RadixTrieNode>;
  leaves: ExecutionTreeCaseLeaf[];
}

function getRec(value: unknown): Record<string, unknown> {
  return isRecord(value) ? (value as Record<string, unknown>) : {};
}

function extractCasePrefixTokens(caseObj: CaseLike): Array<{ key: string; label: string; route: string; action: EntryAction | null }> {
  const tokens: Array<{ key: string; label: string; route: string; action: EntryAction | null }> = [];
  const kind = textOrEmpty(caseObj.kind || 'ui').trim().toLowerCase();
  const ext = getRec(caseObj.extensions);
  if (kind === 'api') {
    const method = textOrEmpty(caseObj.method || 'GET').trim().toUpperCase();
    const route = normalizeRoutePattern(textOrEmpty(caseObj.path || '/'));
    if (route && route !== '/') {
      tokens.push({
        key: `api:${route}`,
        label: `API ${route}`,
        route,
        action: { action: method.toLowerCase(), locator: route, display_name: `${method} ${route}` },
      });
    }
    return tokens;
  }

  const auto = getRec(ext.automation);
  const startUrl = textOrEmpty(auto.start_url).trim();
  const route = startUrl ? normalizeRoutePattern(startUrl) : '';
  if (route) {
    tokens.push({
      key: `route:${route}`,
      label: route,
      route,
      action: { action: 'goto', locator: route, display_name: route, ...(startUrl ? { url: startUrl } : {}) },
    });
  }

  const actions = Array.isArray(auto.actions) ? auto.actions.filter(isRecord) : [];
  // Compress up to the first 3 non-mutating navigation/tab steps as shared Radix prefix tokens.
  const limit = Math.min(actions.length, 3);
  for (let i = 0; i < limit; i += 1) {
    const step = actions[i]!;
    const act = textOrEmpty(step.action).trim().toLowerCase();
    if (!['click', 'goto', 'frame_enter', 'tab_switch'].includes(act)) break;
    const rawTarget = textOrEmpty(step.display_name ?? step.name ?? step.url).trim();
    let locator = rawTarget;
    if (!locator && Array.isArray(step.locators) && isRecord(step.locators[0])) {
      const first = step.locators[0];
      locator = textOrEmpty(first.name ?? first.value).trim();
    }
    if (!locator) break;
    tokens.push({
      key: `step:${act}:${locator.toLowerCase()}`,
      label: `${act === 'click' ? '点击' : act} ${locator}`,
      route,
      action: { action: act, locator, display_name: locator },
    });
  }
  return tokens;
}

function buildRadixTreesForUnanchored(
  unanchoredPairs: Array<{ leaf: ExecutionTreeCaseLeaf; raw: CaseLike }>,
): { nodes: ExecutionTreeNode[]; caseNodeMap: Record<string, string>; radixCount: number; unanchoredCount: number } {
  const root: RadixTrieNode = {
    segment: '',
    label: '',
    routePattern: '',
    entryAction: null,
    children: new Map(),
    leaves: [],
  };
  const fallbackLeaves: ExecutionTreeCaseLeaf[] = [];

  for (const { leaf, raw } of unanchoredPairs) {
    const tokens = extractCasePrefixTokens(raw);
    if (!tokens.length) {
      fallbackLeaves.push(leaf);
      continue;
    }
    let cursor = root;
    for (const tok of tokens) {
      let child = cursor.children.get(tok.key);
      if (!child) {
        child = {
          segment: tok.key,
          label: tok.label,
          routePattern: tok.route,
          entryAction: tok.action,
          children: new Map(),
          leaves: [],
        };
        cursor.children.set(tok.key, child);
      }
      cursor = child;
    }
    cursor.leaves.push(leaf);
  }

  const caseNodeMap: Record<string, string> = {};
  const convert = (trie: RadixTrieNode, parentId: string, pathAcc: string): ExecutionTreeNode => {
    // Radix path compression: collapse single-child chains with zero own leaves into one compact shared node.
    let current = trie;
    const actions: EntryAction[] = [];
    const labels: string[] = [];
    let keyPath = pathAcc;
    if (current.entryAction) actions.push(current.entryAction);
    if (current.label) labels.push(current.label);

    while (current.leaves.length === 0 && current.children.size === 1) {
      const onlyChild = [...current.children.values()][0]!;
      current = onlyChild;
      keyPath = `${keyPath}>${current.segment}`;
      if (current.entryAction) actions.push(current.entryAction);
      if (current.label) labels.push(current.label);
    }

    const nodeId = `radix_${shortSha256(keyPath, 10)}`;
    const children: ExecutionTreeNode[] = [];
    for (const child of current.children.values()) {
      children.push(convert(child, nodeId, `${keyPath}>${child.segment}`));
    }
    for (const leaf of current.leaves) {
      caseNodeMap[leaf.case_id] = nodeId;
    }
    return {
      node_id: nodeId,
      node_kind: 'radix',
      label: labels.join(' → ') || current.routePattern || '共享路径',
      route_pattern: current.routePattern,
      parent_page_id: parentId,
      entry_actions: actions,
      reused_by_count: 0,
      own_case_count: current.leaves.length,
      children,
      cases: current.leaves,
    };
  };

  const nodes: ExecutionTreeNode[] = [];
  for (const child of root.children.values()) {
    nodes.push(convert(child, '', child.segment));
  }
  const radixCount = unanchoredPairs.length - fallbackLeaves.length;
  if (fallbackLeaves.length > 0) {
    for (const leaf of fallbackLeaves) {
      caseNodeMap[leaf.case_id] = 'unanchored';
    }
    nodes.push({
      node_id: 'unanchored',
      node_kind: 'unanchored',
      label: '未锚定用例',
      route_pattern: '',
      parent_page_id: '',
      entry_actions: [],
      reused_by_count: fallbackLeaves.length,
      own_case_count: fallbackLeaves.length,
      children: [],
      cases: fallbackLeaves,
    });
  }
  return { nodes, caseNodeMap, radixCount, unanchoredCount: fallbackLeaves.length };
}

function computeReusedCounts(nodes: ExecutionTreeNode[], visited: Set<string>): number {
  let total = 0;
  for (const node of nodes) {
    if (visited.has(node.node_id)) continue;
    visited.add(node.node_id);
    const childCount = computeReusedCounts(node.children, visited);
    node.own_case_count = node.cases.length;
    node.reused_by_count = node.own_case_count + childCount;
    total += node.reused_by_count;
  }
  return total;
}

function countTreeNodes(nodes: readonly ExecutionTreeNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countTreeNodes(node.children);
  }
  return total;
}

export function buildExecutionTree(
  projectId: unknown,
  { root = workspace() }: { root?: string } = {},
): ExecutionTreeResult {
  const cleanProjectId = requireProjectId(projectId);
  init(root);
  const pageRows = rows(
    `SELECT page_id, route_pattern, sample_url, title, module, node_kind, parent_page_id, entry_actions_json
     FROM inventory_pages WHERE project_id = ? ORDER BY first_seen_at ASC, page_id ASC`,
    [cleanProjectId],
    root,
  );

  const nodeMap = new Map<string, ExecutionTreeNode>();
  for (const row of pageRows) {
    const nodeId = textOrEmpty(row.page_id).trim();
    if (!nodeId) continue;
    const routePattern = textOrEmpty(row.route_pattern).trim();
    const label = textOrEmpty(row.title).trim() || routePattern || nodeId;
    nodeMap.set(nodeId, {
      node_id: nodeId,
      node_kind: normalizeNodeKind(row.node_kind, NODE_KINDS.PAGE),
      label,
      route_pattern: routePattern,
      parent_page_id: textOrEmpty(row.parent_page_id).trim(),
      entry_actions: normalizeEntryActions(row.entry_actions_json),
      reused_by_count: 0,
      own_case_count: 0,
      children: [],
      cases: [],
    });
  }

  // Wire parent -> child links safely (breaking any malformed cycles deterministically).
  const rootNodes: ExecutionTreeNode[] = [];
  const hasAncestor = (startId: string, targetId: string): boolean => {
    const seen = new Set<string>([startId]);
    let cursor = nodeMap.get(startId)?.parent_page_id || '';
    while (cursor && !seen.has(cursor)) {
      if (cursor === targetId) return true;
      seen.add(cursor);
      cursor = nodeMap.get(cursor)?.parent_page_id || '';
    }
    return false;
  };
  for (const node of nodeMap.values()) {
    const parentId = node.parent_page_id;
    const parent = parentId && parentId !== node.node_id ? nodeMap.get(parentId) : undefined;
    if (parent && !hasAncestor(parent.node_id, node.node_id)) {
      parent.children.push(node);
    } else {
      rootNodes.push(node);
    }
  }

  const activeCases = projects.cases(cleanProjectId, { activeOnly: true, root }) as unknown as CaseLike[];
  const auth = projects.auth(cleanProjectId, root) as { ui_case?: string; api_case?: string } | null;
  const authNode = [...nodeMap.values()].find((n) => n.node_kind === NODE_KINDS.AUTH) ?? null;

  const caseNodeMap: Record<string, string> = {};
  const unanchoredPairs: Array<{ leaf: ExecutionTreeCaseLeaf; raw: CaseLike }> = [];
  let anchoredCount = 0;

  for (const raw of activeCases) {
    const caseId = textOrEmpty(raw.id).trim();
    if (!caseId) continue;
    const ext = getRec(raw.extensions);
    const anchorNodeId = textOrEmpty(ext.anchor_node_id).trim();
    const caseKey = textOrEmpty(ext.case_key).trim();
    const isLogin = caseId === auth?.ui_case || caseId === auth?.api_case || caseKey === POSITIVE_UI_LOGIN_KEY;
    const dependsOn = Array.isArray(ext.depends_on)
      ? ext.depends_on.map((d) => textOrEmpty(d).trim()).filter(Boolean)
      : [];
    const leaf: ExecutionTreeCaseLeaf = {
      case_id: caseId,
      title: textOrEmpty(raw.title).trim() || caseId,
      kind: textOrEmpty(raw.kind || 'ui').trim().toLowerCase(),
      module: textOrEmpty(raw.module).trim(),
      revision: Number(raw.revision ?? 1) || 1,
      case_key: caseKey,
      anchor_node_id: anchorNodeId,
      depends_on: dependsOn,
      is_login: isLogin,
    };

    const targetNode = (anchorNodeId && nodeMap.get(anchorNodeId))
      || (isLogin && authNode ? authNode : null);
    if (targetNode) {
      targetNode.cases.push(leaf);
      caseNodeMap[caseId] = targetNode.node_id;
      anchoredCount += 1;
    } else {
      unanchoredPairs.push({ leaf, raw });
    }
  }

  let radixCount = 0;
  let unanchoredCount = 0;
  if (unanchoredPairs.length > 0) {
    const radixResult = buildRadixTreesForUnanchored(unanchoredPairs);
    rootNodes.push(...radixResult.nodes);
    Object.assign(caseNodeMap, radixResult.caseNodeMap);
    radixCount = radixResult.radixCount;
    unanchoredCount = radixResult.unanchoredCount;
  }

  computeReusedCounts(rootNodes, new Set<string>());
  return {
    project_id: cleanProjectId,
    tree: rootNodes,
    case_node_map: caseNodeMap,
    summary: {
      total_nodes: countTreeNodes(rootNodes),
      total_cases: activeCases.length,
      anchored_cases: anchoredCount,
      radix_grouped_cases: radixCount,
      unanchored_cases: unanchoredCount,
    },
  };
}
