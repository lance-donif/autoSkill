// Bounded DAG builder and graceful degradation controller for stateful test flows.

export const DEFAULT_ANCHOR_STOP = 'create_product';

const NEW_CATEGORY_RE = /(?:新增|创建|添加|新建)[^\n，。；]*分类/;
const CLEANUP_REQUEST_RE = /(?:清理|删除|还原|清除)[^\n，。；]*(?:测试数据|脏数据|商品|订单)/;
const REPORT_HINT_RE = /(?:报表|统计|看板|汇总|指标|图表|同比|环比|占比|转化率)/;
const STATEFUL_HINT_RE = /(?:订单|商品|下单|购物车|审批|工单|状态|流转|创建|取消|发货)/;

export function classifyPageCapabilities({ prompt = '', snapshot = null, prdPath = null } = {}) {
  const text = `${String(prompt || '')} ${JSON.stringify(snapshot || {})}`;
  const caps = new Set();
  if (STATEFUL_HINT_RE.test(text) || snapshot?.has_state_actions) {
    caps.add('stateful_flow');
  }
  if (REPORT_HINT_RE.test(text) || snapshot?.has_charts || snapshot?.has_summary_row || Boolean(prdPath)) {
    caps.add('analytical_calc');
  }
  if (caps.size === 0) {
    caps.add('stateful_flow');
  }
  return [...caps];
}

export function discoverUpstreamEntry({ targetRole, knowledge = null, navItems = [], endpoints = null } = {}) {
  const knownRoutes = knowledge?.routes || knowledge?.entries || {};
  if (knownRoutes && typeof knownRoutes === 'object' && knownRoutes[targetRole]) {
    return {
      found: true,
      level: 'L1_knowledge',
      route: knownRoutes[targetRole],
      cross_end: false,
    };
  }

  const labelPatterns = {
    create_product: /(?:商品管理|新增商品|发布商品|创建商品|product)/i,
    create_order: /(?:下单|商城|购物车|结算|订单创建|checkout|cart)/i,
    order_page: /(?:订单管理|订单列表|我的订单|orders)/i,
  };
  const pattern = labelPatterns[targetRole];
  if (pattern && Array.isArray(navItems)) {
    const hit = navItems.find((item) => pattern.test(String(item?.label || item?.name || '')));
    if (hit) {
      return {
        found: true,
        level: 'L2_dom_nav',
        route: hit.url || hit.route || hit.href || '',
        label: hit.label || hit.name || targetRole,
        cross_end: false,
      };
    }
  }

  if (endpoints && typeof endpoints === 'object') {
    const endpointHit = endpoints[targetRole] || (targetRole === 'create_order' ? endpoints.storefront : endpoints.admin);
    if (endpointHit) {
      return {
        found: true,
        level: 'L3_cross_end',
        route: String(endpointHit),
        cross_end: true,
      };
    }
  }

  return {
    found: false,
    level: 'unreachable',
    route: null,
    cross_end: false,
  };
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
} = {}) {
  const text = String(prompt || '');
  const capabilities = classifyPageCapabilities({ prompt: text, prdPath });
  const needsNewCategory = NEW_CATEGORY_RE.test(text);
  const cleanupRequested = CLEANUP_REQUEST_RE.test(text);

  const nodes = [];
  const degradationNotes = [];
  const outOfScope = [];

  if (capabilities.includes('stateful_flow') && targetPage === 'order_page') {
    const productEntry = discoverUpstreamEntry({ targetRole: 'create_product', knowledge, navItems, endpoints });
    const orderEntry = discoverUpstreamEntry({ targetRole: 'create_order', knowledge, navItems, endpoints });

    const canCreateProduct = productEntry.found && permissions.create_product !== false;
    const canCreateOrder = canCreateProduct && orderEntry.found && permissions.create_order !== false;

    if (needsNewCategory) {
      nodes.push({
        id: 'N0_create_category',
        page_role: 'create_category',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        status: permissions.create_category === false ? 'degraded' : 'active',
        reason: permissions.create_category === false ? '无创建分类权限，降级复用已有分类' : undefined,
      });
    }

    if (canCreateProduct) {
      nodes.push({
        id: 'N1_create_product',
        page_role: 'create_product',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        category_strategy: needsNewCategory ? 'use_created_category' : 'reuse_existing',
        entry: productEntry,
        ensure_ready: true,
        status: 'active',
      });
    } else {
      const reason = !productEntry.found ? '未发现创建商品入口' : '当前账号无创建商品权限';
      degradationNotes.push(`上游创建商品受阻（${reason}），已跳过上游造数并降级为当前订单页存量测试`);
      outOfScope.push({ target: '创建商品前置闭环', reason });
      nodes.push({
        id: 'N1_create_product',
        page_role: 'create_product',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        status: 'degraded',
        reason,
      });
    }

    if (canCreateOrder) {
      nodes.push({
        id: 'N2_create_order',
        page_role: 'create_order',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        entry: orderEntry,
        depends_on: ['N1_create_product'],
        status: 'active',
      });
    } else {
      const reason = !canCreateProduct
        ? '前置创建商品不可达，无法新建商品下单'
        : (!orderEntry.found ? '未发现下单入口' : '当前账号无下单权限');
      degradationNotes.push(`上游下单受阻（${reason}），降级为只测当前订单页可用功能`);
      outOfScope.push({ target: '下单前置闭环', reason });
      nodes.push({
        id: 'N2_create_order',
        page_role: 'create_order',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        depends_on: ['N1_create_product'],
        status: 'degraded',
        reason,
      });
    }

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
      nodes.push({
        id: 'N4_cleanup',
        page_role: 'cleanup',
        anchor_stop: DEFAULT_ANCHOR_STOP,
        depends_on: ['N3_order_page'],
        status: 'active',
      });
    }
  } else {
    nodes.push({
      id: 'N1_target_page',
      page_role: targetPage,
      anchor_stop: DEFAULT_ANCHOR_STOP,
      mode: capabilities.includes('analytical_calc') ? 'in_page_calc' : 'single_page',
      status: 'active',
    });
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
    out_of_scope: outOfScope,
  };
}
