// Bounded DAG builder and graceful degradation controller for stateful test flows.

export const DEFAULT_ANCHOR_STOP = 'create_product';

const NEW_CATEGORY_RE = /(?:新增|创建|添加|新建)[^\n，。；]*分类/;
const CLEANUP_REQUEST_RE = /(?:清理|删除|还原|清除)[^\n，。；]*(?:测试数据|脏数据|商品|订单)/;
const REPORT_HINT_RE = /(?:报表|统计|看板|汇总|指标|图表|同比|环比|占比|转化率)/;
const STATEFUL_HINT_RE = /(?:订单|商品|下单|购物车|审批|工单|状态|流转|创建|取消|发货)/;
const REPORT_PAGE_ROLE_RE = /(?:报表|统计|看板|汇总|图表|report|dashboard|analytics)/i;
const ORDER_FLOW_ROLE_RE = /(?:订单|下单|结算|发货|退款|购物车|order|checkout)/i;
const ORDER_PAGE_ROLE_RE = /(?:订单|order)/i;
const ENTITY_LIFECYCLE_RE = /(?:创建|新建|新增|发布|上架|下架|启用|停用|配置|编排|智能体|应用|工作流|商品|工单|审批|活动|表单|任务|生命周期|全流程|完整流程)/i;
const STANDALONE_ASSIGN_RE = /(?<![<>!=])=(?![=>])/;
const METRIC_NAME_RE = /^[\p{sc=Han}A-Za-z][\p{sc=Han}A-Za-z0-9_\s（）()-]{0,48}$/u;

interface FormulaCandidate {
  raw: string;
  metric: string;
  formula: string;
}

interface ProjectMeta {
  name?: unknown;
  category?: unknown;
}

interface SnapshotLike {
  has_state_actions?: unknown;
  has_charts?: unknown;
  has_summary_row?: unknown;
}

interface NavItem {
  label?: unknown;
  name?: unknown;
  url?: unknown;
  route?: unknown;
  href?: unknown;
}

interface KnowledgeLike {
  routes?: Record<string, unknown> | null;
  entries?: Record<string, unknown> | null;
}

interface EndpointsLike {
  storefront?: unknown;
  admin?: unknown;
  [key: string]: unknown;
}

interface PermissionsLike {
  create_product?: boolean;
  create_order?: boolean;
  create_category?: boolean;
  [key: string]: unknown;
}

interface UpstreamEntry {
  found: boolean;
  level: string;
  route: unknown;
  label?: unknown;
  cross_end: boolean;
}

interface OutOfScopeItem {
  target: string;
  reason: string;
}

interface DagNode {
  id: string;
  page_role: string;
  anchor_stop?: string;
  category_strategy?: string;
  entry?: UpstreamEntry;
  ensure_ready?: boolean;
  depends_on?: string[];
  mode?: string;
  do_not_exit_after_create?: boolean;
  status: string;
  reason?: string;
}

interface DependencyNode {
  id?: unknown;
  case_id?: unknown;
  node_id?: unknown;
  feature_id?: unknown;
  depends_on?: unknown;
  dependsOn?: unknown;
  upstream?: unknown;
  prerequisites?: unknown;
  setup_cases?: unknown;
  downstream?: unknown;
  dependents?: unknown;
  impacts?: unknown;
  extensions?: {
    depends_on?: unknown;
    postconditions?: unknown;
    automation?: { setup_cases?: unknown };
  };
}

interface DependencyEdge {
  from?: unknown;
  source?: unknown;
  upstream?: unknown;
  to?: unknown;
  target?: unknown;
  downstream?: unknown;
}

interface GraphInput {
  nodes?: unknown;
  edges?: unknown;
}

interface TraversedEdge {
  from: string;
  to: string;
  direction: string;
}

function cleanFormulaSegment(rawSegment: unknown): string {
  return String(rawSegment || '')
    .trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .replace(/^#+\s+/, '')
    .replace(/\*\*/g, '')
    .trim();
}

function isValidFormulaSides(lhs: string, rhs: string): boolean {
  if (!lhs || !rhs || rhs.includes('://') || STANDALONE_ASSIGN_RE.test(rhs)) return false;
  if (!METRIC_NAME_RE.test(lhs)) return false;
  if (/^[A-Z0-9_]+$/.test(lhs) && !/[+\-*/×÷%()]/.test(rhs)) return false;
  return !/^['"<]/.test(rhs);
}

function parseFormulaCandidate(rawSegment: unknown): FormulaCandidate | null {
  const cleaned = cleanFormulaSegment(rawSegment);
  if (!cleaned || cleaned.includes('://')) return null;
  const eqMatch = STANDALONE_ASSIGN_RE.exec(cleaned);
  if (!eqMatch) return null;
  const rawLhs = cleaned.slice(0, eqMatch.index).trim().replace(/^[`"'「【]+|[`"'」】]+$/g, '').trim();
  const lhs = rawLhs.includes('：') || rawLhs.includes(':')
    ? (rawLhs.split(/[：:]/).at(-1) ?? '').trim()
    : rawLhs;
  const rhs = (cleaned.slice(eqMatch.index + 1).trim().split(/[。；;]/)[0] ?? '').trim().replace(/^[`"'「]+|[`"'」]+$/g, '').trim();
  if (!isValidFormulaSides(lhs, rhs)) return null;
  return { raw: `${lhs} = ${rhs}`, metric: lhs, formula: rhs };
}

function candidatesFromPrdLine(trimmed: string, inCodeFence: boolean): string[] {
  if (inCodeFence) return [trimmed];
  const inlineSpans = [...trimmed.matchAll(/`([^`]+)`/g)]
    .map((m) => m[1] ?? '')
    .filter((span) => STANDALONE_ASSIGN_RE.test(span));
  return inlineSpans.length > 0 ? inlineSpans : [trimmed];
}

function appendLineFormulas(trimmed: string, inCodeFence: boolean, seen: Set<string>, results: FormulaCandidate[]): void {
  for (const candidate of candidatesFromPrdLine(trimmed, inCodeFence)) {
    const parsed = parseFormulaCandidate(candidate);
    if (!parsed) continue;
    const dedupeKey = `${parsed.metric}=${parsed.formula}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      results.push(parsed);
    }
  }
}

export function extractPrdFormulas(prdContent: unknown): FormulaCandidate[] {
  if (typeof prdContent !== 'string' || !prdContent.trim()) return [];
  const results: FormulaCandidate[] = [];
  const seen = new Set<string>();
  let inCodeFence = false;
  for (const rawLine of prdContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (trimmed) appendLineFormulas(trimmed, inCodeFence, seen, results);
  }
  return results;
}

export function inferTargetPageRole(promptOrRequirement: unknown = '', projectMeta: ProjectMeta | null = null): string {
  const primary = String(promptOrRequirement || '').trim();
  const fallback = projectMeta && typeof projectMeta === 'object'
    ? `${String(projectMeta.name || '')} ${String(projectMeta.category || '')}`.trim()
    : '';
  const text = primary || fallback;
  if (!text) return 'general_page';
  if (REPORT_PAGE_ROLE_RE.test(text) && !ORDER_FLOW_ROLE_RE.test(text)) return 'report_page';
  if (ORDER_PAGE_ROLE_RE.test(text)) return 'order_page';
  if (ENTITY_LIFECYCLE_RE.test(text)) return 'entity_lifecycle';
  return 'general_page';
}

export function classifyPageCapabilities(
  { prompt = '', snapshot = null, prdPath = null }: { prompt?: unknown; snapshot?: SnapshotLike | null; prdPath?: unknown } = {},
): string[] {
  const text = `${String(prompt || '')} ${JSON.stringify(snapshot || {})}`;
  const caps = new Set<string>();
  if (STATEFUL_HINT_RE.test(text) || snapshot?.has_state_actions) caps.add('stateful_flow');
  if (REPORT_HINT_RE.test(text) || snapshot?.has_charts || snapshot?.has_summary_row || prdPath) {
    caps.add('analytical_calc');
  }
  if (caps.size === 0) caps.add('stateful_flow');
  return [...caps];
}

const UPSTREAM_LABEL_PATTERNS: Readonly<Record<string, RegExp>> = Object.freeze({
  create_product: /(?:商品管理|新增商品|发布商品|创建商品|product)/i,
  create_order: /(?:下单|商城|购物车|结算|订单创建|checkout|cart)/i,
  order_page: /(?:订单管理|订单列表|我的订单|orders)/i,
});

function matchDomNavEntry(targetRole: string, navItems: unknown): UpstreamEntry | null {
  const pattern = UPSTREAM_LABEL_PATTERNS[targetRole];
  if (!pattern || !Array.isArray(navItems)) return null;
  const hit = (navItems as NavItem[]).find((item) => pattern.test(String(item?.label || item?.name || '')));
  if (!hit) return null;
  return {
    found: true,
    level: 'L2_dom_nav',
    route: hit.url || hit.route || hit.href || '',
    label: hit.label || hit.name || targetRole,
    cross_end: false,
  };
}

export function discoverUpstreamEntry(
  { targetRole = '', knowledge = null, navItems = [], endpoints = null }: {
    targetRole?: string;
    knowledge?: KnowledgeLike | null;
    navItems?: unknown[];
    endpoints?: EndpointsLike | null;
  } = {},
): UpstreamEntry {
  const knownRoutes = knowledge?.routes || knowledge?.entries || {};
  if (knownRoutes && typeof knownRoutes === 'object' && knownRoutes[targetRole]) {
    return { found: true, level: 'L1_knowledge', route: knownRoutes[targetRole], cross_end: false };
  }
  const domHit = matchDomNavEntry(targetRole, navItems);
  if (domHit) return domHit;
  if (endpoints && typeof endpoints === 'object') {
    const endpointHit = endpoints[targetRole] || (targetRole === 'create_order' ? endpoints.storefront : endpoints.admin);
    if (endpointHit) return { found: true, level: 'L3_cross_end', route: String(endpointHit), cross_end: true };
  }
  return { found: false, level: 'unreachable', route: null, cross_end: false };
}

function buildProductStepNode(
  canCreateProduct: boolean,
  productEntry: UpstreamEntry,
  needsNewCategory: boolean,
  degradationNotes: string[],
  outOfScope: OutOfScopeItem[],
): DagNode {
  if (canCreateProduct) {
    return {
      id: 'N1_create_product',
      page_role: 'create_product',
      anchor_stop: DEFAULT_ANCHOR_STOP,
      category_strategy: needsNewCategory ? 'use_created_category' : 'reuse_existing',
      entry: productEntry,
      ensure_ready: true,
      status: 'active',
    };
  }
  const reason = !productEntry.found ? '未发现创建商品入口' : '当前账号无创建商品权限';
  degradationNotes.push(`上游创建商品受阻（${reason}），已跳过上游造数并降级为当前订单页存量测试`);
  outOfScope.push({ target: '创建商品前置闭环', reason });
  return { id: 'N1_create_product', page_role: 'create_product', anchor_stop: DEFAULT_ANCHOR_STOP, status: 'degraded', reason };
}

function buildOrderStepNode(
  canCreateOrder: boolean,
  canCreateProduct: boolean,
  orderEntry: UpstreamEntry,
  degradationNotes: string[],
  outOfScope: OutOfScopeItem[],
): DagNode {
  if (canCreateOrder) {
    return {
      id: 'N2_create_order',
      page_role: 'create_order',
      anchor_stop: DEFAULT_ANCHOR_STOP,
      entry: orderEntry,
      depends_on: ['N1_create_product'],
      status: 'active',
    };
  }
  const reason = !canCreateProduct
    ? '前置创建商品不可达，无法新建商品下单'
    : (!orderEntry.found ? '未发现下单入口' : '当前账号无下单权限');
  degradationNotes.push(`上游下单受阻（${reason}），降级为只测当前订单页可用功能`);
  outOfScope.push({ target: '下单前置闭环', reason });
  return {
    id: 'N2_create_order',
    page_role: 'create_order',
    anchor_stop: DEFAULT_ANCHOR_STOP,
    depends_on: ['N1_create_product'],
    status: 'degraded',
    reason,
  };
}

function buildOrderFlowDag({
  needsNewCategory, cleanupRequested, paymentAvailable, knowledge, navItems, endpoints, permissions,
}: {
  needsNewCategory: boolean;
  cleanupRequested: boolean;
  paymentAvailable: boolean;
  knowledge: KnowledgeLike | null;
  navItems: unknown[];
  endpoints: EndpointsLike | null;
  permissions: PermissionsLike;
}): { nodes: DagNode[]; degradationNotes: string[]; outOfScope: OutOfScopeItem[] } {
  const nodes: DagNode[] = [];
  const degradationNotes: string[] = [];
  const outOfScope: OutOfScopeItem[] = [];
  const productEntry = discoverUpstreamEntry({ targetRole: 'create_product', knowledge, navItems, endpoints });
  const orderEntry = discoverUpstreamEntry({ targetRole: 'create_order', knowledge, navItems, endpoints });
  const canCreateProduct = productEntry.found && permissions.create_product !== false;
  const canCreateOrder = canCreateProduct && orderEntry.found && permissions.create_order !== false;

  if (needsNewCategory) {
    const allowed = permissions.create_category !== false;
    nodes.push({
      id: 'N0_create_category',
      page_role: 'create_category',
      anchor_stop: DEFAULT_ANCHOR_STOP,
      status: allowed ? 'active' : 'degraded',
      reason: allowed ? undefined : '无创建分类权限，降级复用已有分类',
    });
  }
  nodes.push(buildProductStepNode(canCreateProduct, productEntry, needsNewCategory, degradationNotes, outOfScope));
  nodes.push(buildOrderStepNode(canCreateOrder, canCreateProduct, orderEntry, degradationNotes, outOfScope));
  nodes.push({
    id: 'N3_order_page',
    page_role: 'order_page',
    anchor_stop: DEFAULT_ANCHOR_STOP,
    depends_on: canCreateOrder ? ['N2_create_order'] : [],
    mode: canCreateOrder ? 'closed_loop' : 'existing_data_only',
    status: 'active',
  });
  if (!paymentAvailable) {
    const payReason = '默认无真实支付通道，跳过需支付回调的后续状态流转，保留待付款/取消及存量订单测试';
    degradationNotes.push(payReason);
    outOfScope.push({ target: '支付后订单状态流转', reason: payReason });
  }
  if (cleanupRequested && canCreateOrder) {
    nodes.push({ id: 'N4_cleanup', page_role: 'cleanup', anchor_stop: DEFAULT_ANCHOR_STOP, depends_on: ['N3_order_page'], status: 'active' });
  }
  return { nodes, degradationNotes, outOfScope };
}

function buildEntityLifecycleNodes(needsNewCategory: boolean): DagNode[] {
  return [
    { id: 'N1_discover_controls', page_role: 'discover_controls', mode: 'full_dom_and_hover_scan', status: 'active' },
    {
      id: 'N2_create_entity',
      page_role: 'create_entity',
      category_strategy: needsNewCategory ? 'create_if_requested' : 'reuse_existing',
      depends_on: ['N1_discover_controls'],
      status: 'active',
    },
    {
      id: 'N3_configure_and_save',
      page_role: 'configure_entity',
      depends_on: ['N2_create_entity'],
      do_not_exit_after_create: true,
      status: 'active',
    },
    { id: 'N4_publish_or_enable', page_role: 'publish_or_enable', depends_on: ['N3_configure_and_save'], status: 'active' },
    {
      id: 'N5_state_transitions_and_list_verify',
      page_role: 'state_transitions_verify',
      depends_on: ['N4_publish_or_enable'],
      mode: 'full_lifecycle_closed_loop',
      status: 'active',
    },
  ];
}

export function buildBoundedDag({
  targetPage = 'order_page',
  prompt = '',
  knowledge = null,
  navItems = [],
  endpoints = null,
  permissions = {},
  paymentAvailable = false,
  prdPath = null,
}: {
  targetPage?: string;
  prompt?: unknown;
  knowledge?: KnowledgeLike | null;
  navItems?: unknown[];
  endpoints?: EndpointsLike | null;
  permissions?: PermissionsLike;
  paymentAvailable?: unknown;
  prdPath?: unknown;
} = {}) {
  const text = String(prompt || '');
  const capabilities = classifyPageCapabilities({ prompt: text, prdPath });
  const needsNewCategory = NEW_CATEGORY_RE.test(text);
  const cleanupRequested = CLEANUP_REQUEST_RE.test(text);

  let nodes: DagNode[];
  let degradationNotes: string[] = [];
  let outOfScope: OutOfScopeItem[] = [];
  if (capabilities.includes('stateful_flow') && targetPage === 'order_page') {
    const built = buildOrderFlowDag({
      needsNewCategory, cleanupRequested, paymentAvailable: Boolean(paymentAvailable), knowledge, navItems, endpoints, permissions,
    });
    nodes = built.nodes;
    degradationNotes = built.degradationNotes;
    outOfScope = built.outOfScope;
  } else if (capabilities.includes('stateful_flow') && targetPage === 'entity_lifecycle') {
    nodes = buildEntityLifecycleNodes(needsNewCategory);
  } else {
    nodes = [{
      id: 'N1_target_page',
      page_role: targetPage,
      anchor_stop: DEFAULT_ANCHOR_STOP,
      mode: capabilities.includes('analytical_calc') ? 'in_page_calc' : 'single_page',
      status: 'active',
    }];
  }

  return {
    target_page: targetPage,
    capabilities,
    anchor_stop: DEFAULT_ANCHOR_STOP,
    category_strategy: needsNewCategory ? 'create_if_requested' : 'reuse_existing',
    cleanup_requested: cleanupRequested,
    db_access: false,
    payment_available: Boolean(paymentAvailable),
    prd_path: prdPath || null,
    nodes,
    degraded: degradationNotes.length > 0,
    degradation_notes: degradationNotes,
    lifecycle_policy: {
      continue_into_config_page: true,
      cover_all_defined_states: true,
      discover_hidden_and_hover_controls: true,
    },
    out_of_scope: outOfScope,
  };
}

function normalizeNodeId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const obj = value as DependencyNode;
    const raw = obj.id ?? obj.case_id ?? obj.node_id ?? obj.feature_id ?? '';
    return String(raw).trim();
  }
  return '';
}

function collectListIds(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const out: string[] = [];
  for (const entry of rawList) {
    const id = normalizeNodeId(entry);
    if (id) out.push(id);
  }
  return out;
}

function addDirectedEdge(
  upstreamMap: Map<string, Set<string>>,
  downstreamMap: Map<string, Set<string>>,
  upstreamId: string,
  downstreamId: string,
): void {
  if (!upstreamId || !downstreamId || upstreamId === downstreamId) return;
  let ups = upstreamMap.get(downstreamId);
  if (!ups) {
    ups = new Set<string>();
    upstreamMap.set(downstreamId, ups);
  }
  let downs = downstreamMap.get(upstreamId);
  if (!downs) {
    downs = new Set<string>();
    downstreamMap.set(upstreamId, downs);
  }
  ups.add(upstreamId);
  downs.add(downstreamId);
}

function registerNodeDependencies(
  node: DependencyNode,
  upstreamMap: Map<string, Set<string>>,
  downstreamMap: Map<string, Set<string>>,
): void {
  const nodeId = normalizeNodeId(node);
  if (!nodeId) return;
  const upstreamRefs = [
    ...collectListIds(node.depends_on),
    ...collectListIds(node.dependsOn),
    ...collectListIds(node.extensions?.depends_on),
    ...collectListIds(node.upstream),
    ...collectListIds(node.prerequisites),
    ...collectListIds(node.setup_cases),
    ...collectListIds(node.extensions?.automation?.setup_cases),
  ];
  for (const depId of upstreamRefs) {
    addDirectedEdge(upstreamMap, downstreamMap, depId, nodeId);
  }
  const downstreamRefs = [
    ...collectListIds(node.downstream),
    ...collectListIds(node.dependents),
    ...collectListIds(node.impacts),
    ...collectListIds(node.extensions?.postconditions),
  ];
  for (const childId of downstreamRefs) {
    addDirectedEdge(upstreamMap, downstreamMap, nodeId, childId);
  }
}

function buildAdjacencyMaps(casesOrGraph: unknown): {
  upstreamMap: Map<string, Set<string>>;
  downstreamMap: Map<string, Set<string>>;
} {
  const upstreamMap = new Map<string, Set<string>>();
  const downstreamMap = new Map<string, Set<string>>();
  const graph = casesOrGraph && typeof casesOrGraph === 'object' ? (casesOrGraph as GraphInput) : null;
  const nodes = Array.isArray(casesOrGraph)
    ? casesOrGraph
    : (Array.isArray(graph?.nodes) ? graph.nodes : []);
  for (const node of nodes) {
    if (node && typeof node === 'object') {
      registerNodeDependencies(node as DependencyNode, upstreamMap, downstreamMap);
    }
  }
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') continue;
    const edgeObj = edge as DependencyEdge;
    const fromId = normalizeNodeId(edgeObj.from ?? edgeObj.source ?? edgeObj.upstream);
    const toId = normalizeNodeId(edgeObj.to ?? edgeObj.target ?? edgeObj.downstream);
    addDirectedEdge(upstreamMap, downstreamMap, fromId, toId);
  }
  return { upstreamMap, downstreamMap };
}

function walkClosure(
  seeds: string[],
  adjacency: Map<string, Set<string>>,
  direction: string,
): { discovered: string[]; distances: Map<string, number>; traversedEdges: TraversedEdge[] } {
  const visited = new Set<string>(seeds);
  const discovered: string[] = [];
  const distances = new Map<string, number>();
  const traversedEdges: TraversedEdge[] = [];
  const queue = seeds.map((seed) => ({ id: seed, depth: 0 }));
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (!current) continue;
    const neighbors = adjacency.get(current.id);
    if (!neighbors) continue;
    const sorted = [...neighbors].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const nextId of sorted) {
      traversedEdges.push({ from: current.id, to: nextId, direction });
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      discovered.push(nextId);
      distances.set(nextId, current.depth + 1);
      queue.push({ id: nextId, depth: current.depth + 1 });
    }
  }
  return { discovered, distances, traversedEdges };
}

function mergeDistances(
  seed: string[],
  upDistances: Map<string, number>,
  downDistances: Map<string, number>,
): Record<string, number> {
  const distances: Record<string, number> = {};
  for (const id of seed) {
    distances[id] = 0;
  }
  for (const [id, dist] of upDistances.entries()) {
    const prev = distances[id];
    distances[id] = prev === undefined ? dist : Math.min(prev, dist);
  }
  for (const [id, dist] of downDistances.entries()) {
    const prev = distances[id];
    distances[id] = prev === undefined ? dist : Math.min(prev, dist);
  }
  return distances;
}

export function transitiveImpact(cases: unknown, seedIds: unknown = []) {
  const rawSeeds = Array.isArray(seedIds) || seedIds instanceof Set ? [...seedIds] : [seedIds];
  const seedSet = new Set<string>();
  for (const item of rawSeeds) {
    const id = normalizeNodeId(item);
    if (id) seedSet.add(id);
  }
  const seed = [...seedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (seed.length === 0) {
    return { seed: [], upstream: [], downstream: [], all: [], distances: {} as Record<string, number>, edges: [] as TraversedEdge[] };
  }

  const { upstreamMap, downstreamMap } = buildAdjacencyMaps(cases);
  const up = walkClosure(seed, upstreamMap, 'upstream');
  const down = walkClosure(seed, downstreamMap, 'downstream');
  const allSet = new Set([...seed, ...up.discovered, ...down.discovered]);
  return {
    seed,
    upstream: up.discovered,
    downstream: down.discovered,
    all: [...allSet],
    distances: mergeDistances(seed, up.distances, down.distances),
    edges: [...up.traversedEdges, ...down.traversedEdges],
  };
}
