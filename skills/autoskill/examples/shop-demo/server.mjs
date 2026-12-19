// Enterprise e-commerce simulation target (星选商城 v2) with full Product/Coupon/Address CRUD,
// multi-condition form validation, fixed-column admin tables, and configurable bug switches.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateCode, renderCaptchaPng } from './captcha-png.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const WEB = join(THIS_DIR, 'web');
export const COOKIE = 'shop_session';

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
});

// Synthetic test accounts; never rendered in web HTML/JS.
export const USERS = Object.freeze({
  mock_buyer: { password: 'MockBuyerPass!001', id: 'U-101', display_name: '测试买家', role: 'buyer' },
  mock_vip: { password: 'MockVipPass!001', id: 'U-102', display_name: 'VIP会员', role: 'vip' },
});

export const VALID_CATEGORIES = Object.freeze(['数码', '家居', '服饰', '食品']);
export const VALID_CHANNELS = Object.freeze(['web', 'app', 'all']);
export const VALID_PRODUCT_STATUS = Object.freeze(['active', 'draft', 'offline']);
export const VALID_COUPON_STATUS = Object.freeze(['active', 'scheduled', 'disabled']);
export const VALID_ADDRESS_TAGS = Object.freeze(['家', '公司', '其他']);

export const PRODUCTS_SEED = Object.freeze([
  {
    id: 'P-101',
    sku: 'SKU-KB8701',
    name: '机械键盘 K87',
    category: '数码',
    price: 299,
    cost_price: 165,
    stock: 5,
    status: 'active',
    channel: 'all',
    compliance_checked: true,
    description: '热插拔红轴 87 键机械键盘',
    updated_at: '2026-12-01T08:00:00.000Z',
  },
  {
    id: 'P-102',
    sku: 'SKU-AP2002',
    name: '无线降噪耳机 AirPro',
    category: '数码',
    price: 599,
    cost_price: 340,
    stock: 3,
    status: 'active',
    channel: 'all',
    compliance_checked: true,
    description: '主动降噪蓝牙耳机',
    updated_at: '2026-12-02T09:30:00.000Z',
  },
  {
    id: 'P-201',
    sku: 'SKU-CUP450',
    name: '保温咖啡杯 450ml',
    category: '家居',
    price: 79,
    cost_price: 32,
    stock: 8,
    status: 'active',
    channel: 'all',
    compliance_checked: true,
    description: '316 不锈钢真空保温杯',
    updated_at: '2026-12-03T10:15:00.000Z',
  },
  {
    id: 'P-202',
    sku: 'SKU-LMP102',
    name: '智能台灯 Lite',
    category: '家居',
    price: 149,
    cost_price: 76,
    stock: 4,
    status: 'active',
    channel: 'web',
    compliance_checked: true,
    description: '无频闪护眼 LED 书桌台灯',
    updated_at: '2026-12-04T11:20:00.000Z',
  },
  {
    id: 'P-301',
    sku: 'SKU-HDY320',
    name: '纯棉连帽卫衣',
    category: '服饰',
    price: 189,
    cost_price: 88,
    stock: 6,
    status: 'active',
    channel: 'all',
    compliance_checked: true,
    description: '320g 重磅纯棉宽松卫衣',
    updated_at: '2026-12-05T14:00:00.000Z',
  },
  {
    id: 'P-302',
    sku: 'SKU-BAG990',
    name: '限量联名帆布包',
    category: '服饰',
    price: 129,
    cost_price: 55,
    stock: 0,
    status: 'active',
    channel: 'app',
    compliance_checked: true,
    description: '限量款厚帆布托特包（当前缺货）',
    updated_at: '2026-12-06T16:40:00.000Z',
  },
]);

export const COUPONS_SEED = Object.freeze([
  {
    id: 'CPN-101',
    code: 'SAVE20',
    title: '满100减20全场通用券',
    face_value: 20,
    min_threshold: 100,
    total_quota: 500,
    used_count: 12,
    start_date: '2026-01-01',
    end_date: '2027-12-31',
    category_scope: 'all',
    channel: 'all',
    status: 'active',
    updated_at: '2026-12-01T08:00:00.000Z',
  },
  {
    id: 'CPN-102',
    code: 'DIGI50',
    title: '数码专享满300减50',
    face_value: 50,
    min_threshold: 300,
    total_quota: 200,
    used_count: 8,
    start_date: '2026-01-01',
    end_date: '2027-12-31',
    category_scope: '数码',
    channel: 'all',
    status: 'active',
    updated_at: '2026-12-02T09:00:00.000Z',
  },
  {
    id: 'CPN-103',
    code: 'HOME15',
    title: '家居焕新满80减15',
    face_value: 15,
    min_threshold: 80,
    total_quota: 300,
    used_count: 5,
    start_date: '2026-01-01',
    end_date: '2027-12-31',
    category_scope: '家居',
    channel: 'web',
    status: 'disabled',
    updated_at: '2026-12-03T10:00:00.000Z',
  },
]);

export const ADDRESSES_SEED = Object.freeze({
  mock_buyer: [
    {
      id: 'ADDR-101',
      receiver_name: '林星辰',
      receiver_phone: '13800138000',
      region: '上海市 浦东新区',
      detail_address: '张江高科技园区科苑路 88 号 3 栋 502 室',
      tag: '公司',
      is_default: true,
      updated_at: '2026-12-01T08:00:00.000Z',
    },
    {
      id: 'ADDR-102',
      receiver_name: '林星辰',
      receiver_phone: '13800138001',
      region: '上海市 徐汇区',
      detail_address: '漕溪北路 1200 号 6 号楼 1101 室',
      tag: '家',
      is_default: false,
      updated_at: '2026-12-02T08:00:00.000Z',
    },
  ],
  mock_vip: [
    {
      id: 'ADDR-201',
      receiver_name: '陈明轩',
      receiver_phone: '13900139000',
      region: '北京市 海淀区',
      detail_address: '中关村软件园二期西扩区 9 号楼',
      tag: '公司',
      is_default: true,
      updated_at: '2026-12-01T08:00:00.000Z',
    },
  ],
});

export const BUG_DEFINITIONS = Object.freeze([
  'login_wrong_captcha_passes',
  'login_empty_password_500',
  'product_search_ignored',
  'product_price_sort_broken',
  'cart_total_wrong',
  'cart_exceed_stock',
  'checkout_coupon_not_applied',
  'checkout_no_stock_deduct',
  'order_cancel_no_restock',
  'order_shipped_can_cancel',
]);

export const CRUD_BUG_DEFINITIONS = Object.freeze([
  'product_draft_margin_bypass',
  'coupon_quota_below_used',
  'address_delete_default_no_fallback',
]);

const ALL_BUG_DEFINITIONS = Object.freeze([...BUG_DEFINITIONS, ...CRUD_BUG_DEFINITIONS]);

const DEFAULT_ENABLED_CRUD_BUGS = Object.freeze([
  'product_draft_margin_bypass',
  'coupon_quota_below_used',
  'address_delete_default_no_fallback',
]);

const ORDER_LABELS = Object.freeze({
  pending: '待支付',
  paid: '已支付',
  shipped: '已发货',
  completed: '已完成',
  cancelled: '已取消',
  refunded: '已退款',
});

function compareSecret(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function nowIso() {
  return new Date().toISOString();
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
export function buildBugMap(spec = 'default') {
  const map = Object.fromEntries(ALL_BUG_DEFINITIONS.map((name) => [name, false]));
  if (spec === 'default' || spec === undefined) {
    for (const name of DEFAULT_ENABLED_CRUD_BUGS) map[name] = true;
    return map;
  }
  if (spec === true || spec === 'all') {
    for (const name of ALL_BUG_DEFINITIONS) map[name] = true;
    return map;
  }
  if (!spec || spec === 'none') return map;
  if (Array.isArray(spec)) {
    for (const item of spec) {
      if (typeof item === 'string' && item in map) map[item] = true;
    }
    return map;
  }
  if (typeof spec === 'string') {
    for (const item of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (item in map) map[item] = true;
    }
    return map;
  }
  if (typeof spec === 'object') {
    for (const name of ALL_BUG_DEFINITIONS) {
      if (name in spec) map[name] = Boolean(spec[name]);
    }
  }
  return map;
}

function sendBytes(req, res, status, contentType, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : data);
  return true;
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  return sendBytes(req, res, status, 'application/json; charset=utf-8', data, extraHeaders);
}

function sendError(req, res, status, code, message, extra = {}) {
  return sendJson(req, res, status, { code, message, ...extra });
}

function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        req.destroy();
        rejectPromise(new Error('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

function parseJsonBody(raw) {
  if (!raw.length) return {};
  const text = raw.toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json_object_required');
  }
  return parsed;
}

function parseCookies(header) {
  const map = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function extractToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[COOKIE] ?? null;
}

function createState(bugsSpec, adminKey) {
  const state = {
    bugs: buildBugMap(bugsSpec),
    adminKey: adminKey || randomBytes(16).toString('hex'),
    sessions: new Map(),
    captchas: new Map(),
    products: [],
    coupons: [],
    addresses: new Map(),
    carts: new Map(),
    orders: [],
    nextProductSeq: 401,
    nextCouponSeq: 201,
    nextAddressSeq: 301,
    nextOrderSeq: 1001,
  };
  resetBusinessData(state, { keepBugs: true, keepSessions: false });
  return state;
}

function resetBusinessData(state, { keepBugs = true, keepSessions = false } = {}) {
  if (!keepBugs) state.bugs = buildBugMap('none');
  if (!keepSessions) state.sessions.clear();
  state.captchas.clear();
  state.products = PRODUCTS_SEED.map((item) => ({ ...item }));
  state.coupons = COUPONS_SEED.map((item) => ({ ...item }));
  state.addresses.clear();
  for (const [uname, list] of Object.entries(ADDRESSES_SEED)) {
    state.addresses.set(uname, list.map((a) => ({ ...a })));
  }
  state.carts.clear();
  state.orders = [];
  state.nextProductSeq = 401;
  state.nextCouponSeq = 201;
  state.nextAddressSeq = 301;
  state.nextOrderSeq = 1001;
}

function getCart(state, username) {
  if (!state.carts.has(username)) state.carts.set(username, []);
  return state.carts.get(username);
}

function getUserAddresses(state, username) {
  if (!state.addresses.has(username)) state.addresses.set(username, []);
  return state.addresses.get(username);
}

function buildCartSummary(state, username) {
  const entries = getCart(state, username);
  const items = [];
  let selectedCount = 0;
  let totalQuantity = 0;
  let selectedAmount = 0;
  let totalAmount = 0;
  for (const entry of entries) {
    const prod = state.products.find((p) => p.id === entry.product_id);
    if (!prod) continue;
    const subtotal = prod.price * entry.quantity;
    items.push({
      product_id: prod.id,
      sku: prod.sku,
      name: prod.name,
      category: prod.category,
      price: prod.price,
      stock: prod.stock,
      quantity: entry.quantity,
      selected: entry.selected,
      subtotal,
    });
    totalQuantity += entry.quantity;
    const contribution = state.bugs.cart_total_wrong ? prod.price : subtotal;
    totalAmount += contribution;
    if (entry.selected) {
      selectedCount += 1;
      selectedAmount += contribution;
    }
  }
  return {
    items,
    selected_count: selectedCount,
    total_quantity: totalQuantity,
    selected_amount: selectedAmount,
    total_amount: totalAmount,
  };
}

function allowedActionsForOrder(state, order) {
  if (order.status === 'pending') return ['pay', 'cancel'];
  if (order.status === 'paid') return ['ship', 'refund'];
  if (order.status === 'shipped') {
    return state.bugs.order_shipped_can_cancel ? ['confirm', 'cancel'] : ['confirm'];
  }
  return [];
}

function serializeOrder(state, order) {
  return {
    ...order,
    status_label: ORDER_LABELS[order.status] || order.status,
    allowed_actions: allowedActionsForOrder(state, order),
    items: order.items.map((it) => ({ ...it })),
    timeline: order.timeline.map((t) => ({ ...t })),
  };
}

function serializeCoupon(c) {
  return {
    ...c,
    remaining_quota: c.total_quota - c.used_count,
  };
}

function serializeProduct(p) {
  const marginPct = p.price > 0 ? Number((((p.price - p.cost_price) / p.price) * 100).toFixed(1)) : 0;
  return {
    ...p,
    margin_pct: marginPct,
  };
}

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const dt = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(dt);
}

function computePricing(state, items, rawCoupon) {
  const itemsAmount = items.reduce((sum, it) => sum + it.subtotal, 0);
  const shippingFee = itemsAmount >= 99 ? 0 : 10;
  const code = String(rawCoupon ?? '').trim().toUpperCase();
  if (!code) {
    return {
      ok: true,
      items_amount: itemsAmount,
      shipping_fee: shippingFee,
      coupon_code: '',
      coupon_applied: false,
      discount: 0,
      payable_amount: itemsAmount + shippingFee,
      coupon_ref: null,
    };
  }
  const cpn = state.coupons.find((c) => c.code.toUpperCase() === code);
  if (!cpn) {
    return { ok: false, status: 422, code: 'INVALID_COUPON', message: '优惠券码无效' };
  }
  if (cpn.status !== 'active') {
    return { ok: false, status: 422, code: 'COUPON_INACTIVE', message: `优惠券 ${cpn.code} 当前不可用（状态：${cpn.status}）` };
  }
  if (cpn.used_count >= cpn.total_quota) {
    return { ok: false, status: 422, code: 'COUPON_EXHAUSTED', message: `优惠券 ${cpn.code} 已领完` };
  }
  const today = nowIso().slice(0, 10);
  if (today < cpn.start_date || today > cpn.end_date) {
    return { ok: false, status: 422, code: 'COUPON_EXPIRED', message: `优惠券 ${cpn.code} 不在有效期内（${cpn.start_date} ~ ${cpn.end_date}）` };
  }
  const eligibleAmount = cpn.category_scope === 'all'
    ? itemsAmount
    : items.filter((it) => it.category === cpn.category_scope).reduce((sum, it) => sum + it.subtotal, 0);
  if (cpn.category_scope !== 'all' && eligibleAmount <= 0) {
    return { ok: false, status: 422, code: 'COUPON_CATEGORY_MISMATCH', message: `优惠券 ${cpn.code} 仅限「${cpn.category_scope}」分类商品使用` };
  }
  if (eligibleAmount < cpn.min_threshold) {
    return { ok: false, status: 422, code: 'COUPON_THRESHOLD', message: `优惠券 ${cpn.code} 需满 ${cpn.min_threshold} 元可用` };
  }
  return {
    ok: true,
    items_amount: itemsAmount,
    shipping_fee: shippingFee,
    coupon_code: cpn.code,
    coupon_applied: true,
    discount: cpn.face_value,
    payable_amount: Math.max(0, itemsAmount + shippingFee - cpn.face_value),
    coupon_ref: cpn,
  };
}

function applyBugUpdates(state, body) {
  if (body.all === true) {
    state.bugs = buildBugMap('all');
  } else if (body.all === false) {
    state.bugs = buildBugMap('none');
  }
  if (body.bugs && typeof body.bugs === 'object') {
    for (const name of ALL_BUG_DEFINITIONS) {
      if (name in body.bugs) state.bugs[name] = Boolean(body.bugs[name]);
    }
  }
  return { bugs: { ...state.bugs } };
}

function handleAdminControlRoutes(req, res, path, body, state) {
  const provided = String(req.headers['x-shop-admin-key'] || '');
  if (!compareSecret(provided, state.adminKey)) {
    return sendError(req, res, 403, 'FORBIDDEN', '无权访问测试控制接口');
  }
  if (path === '/__test_control/bugs' && req.method === 'GET') {
    return sendJson(req, res, 200, { bugs: { ...state.bugs } });
  }
  if (path === '/__test_control/bugs' && req.method === 'POST') {
    return sendJson(req, res, 200, applyBugUpdates(state, body));
  }
  if (path === '/__test_control/reset' && req.method === 'POST') {
    resetBusinessData(state, {
      keepBugs: body.keep_bugs !== false,
      keepSessions: Boolean(body.keep_sessions),
    });
    return sendJson(req, res, 200, { ok: true, bugs: { ...state.bugs } });
  }
  return sendError(req, res, 404, 'NOT_FOUND', '未知控制接口');
}

function handleAuthRoutes(req, res, path, query, body, state, currentUser) {
  if (path === '/api/captcha' && (req.method === 'GET' || req.method === 'HEAD')) {
    const id = randomBytes(12).toString('hex');
    const code = generateCode(4);
    state.captchas.set(id, { code, expiresAt: Date.now() + 5 * 60_000 });
    return sendJson(req, res, 200, { captcha_id: id, image_url: `/api/captcha.png?id=${id}` });
  }
  if (path === '/api/captcha.png' && (req.method === 'GET' || req.method === 'HEAD')) {
    const id = query.get('id') || '';
    const record = state.captchas.get(id);
    if (!record) return sendError(req, res, 404, 'CAPTCHA_NOT_FOUND', '验证码已过期');
    return sendBytes(req, res, 200, 'image/png', renderCaptchaPng(record.code));
  }
  if (path === '/api/login' && req.method === 'POST') {
    return handleLogin(req, res, body, state);
  }
  if (path === '/api/me' && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!currentUser) return sendError(req, res, 401, 'UNAUTHENTICATED', '请先登录');
    return sendJson(req, res, 200, currentUser);
  }
  if (path === '/api/logout' && req.method === 'POST') {
    const token = extractToken(req);
    if (token) state.sessions.delete(token);
    return sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly` });
  }
  return null;
}

function handleLogin(req, res, body, state) {
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  const captchaId = String(body.captcha_id ?? '').trim();
  const captchaCode = String(body.captcha_code ?? '').trim();

  if (!username) {
    return sendError(req, res, 422, 'VALIDATION', '请输入账号', { fields: { username: '请输入账号' } });
  }
  if (!password) {
    if (state.bugs.login_empty_password_500) {
      return sendError(req, res, 500, 'INTERNAL_ERROR', '服务器内部错误');
    }
    return sendError(req, res, 422, 'VALIDATION', '请输入密码', { fields: { password: '请输入密码' } });
  }

  const captchaRec = state.captchas.get(captchaId);
  state.captchas.delete(captchaId);
  if (!state.bugs.login_wrong_captcha_passes) {
    if (!captchaRec || Date.now() > captchaRec.expiresAt) {
      return sendError(req, res, 422, 'CAPTCHA_EXPIRED', '验证码已失效，请刷新后重试', { fields: { captcha_code: '验证码已失效' } });
    }
    if (!captchaCode || captchaCode.toUpperCase() !== captchaRec.code.toUpperCase()) {
      return sendError(req, res, 422, 'CAPTCHA_INVALID', '验证码错误，请重新输入', { fields: { captcha_code: '验证码错误' } });
    }
  }

  const user = USERS[username];
  if (!user || !compareSecret(password, user.password)) {
    return sendError(req, res, 401, 'INVALID_CREDENTIALS', '账号或密码错误');
  }

  const token = randomBytes(24).toString('hex');
  const publicUser = { id: user.id, username, display_name: user.display_name, role: user.role };
  state.sessions.set(token, publicUser);
  return sendJson(req, res, 200, { token, user: publicUser }, {
    'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`,
  });
}

// ---------- Buyer Product Browsing ----------
function handleProductRoutes(req, res, path, query, state) {
  if (path === '/api/products' && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const category = String(query.get('category') || '').trim();
    const sort = String(query.get('sort') || 'default').trim();
    let items = state.products.filter((p) => p.status === 'active').map((p) => serializeProduct(p));
    if (q && !state.bugs.product_search_ignored) {
      items = items.filter((p) => (
        p.name.toLowerCase().includes(q)
        || p.description.toLowerCase().includes(q)
        || p.sku.toLowerCase().includes(q)
      ));
    }
    if (category) {
      items = items.filter((p) => p.category === category);
    }
    if (sort === 'price_asc') {
      items.sort((a, b) => (state.bugs.product_price_sort_broken ? b.price - a.price : a.price - b.price));
    } else if (sort === 'price_desc') {
      items.sort((a, b) => (state.bugs.product_price_sort_broken ? a.price - b.price : b.price - a.price));
    }
    const categories = [...new Set(state.products.filter((p) => p.status === 'active').map((p) => p.category))];
    return sendJson(req, res, 200, { items, total: items.length, categories });
  }
  const detailMatch = /^\/api\/products\/([^/]+)$/.exec(path);
  if (detailMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const prod = state.products.find((p) => p.id === detailMatch[1]);
    if (!prod) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
    return sendJson(req, res, 200, { product: serializeProduct(prod) });
  }
  return null;
}

// ---------- Enterprise Admin Product CRUD ----------
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function validateProductPayload(state, body, existingId = null) {
  const fields = {};
  const name = String(body.name ?? '').trim();
  const sku = String(body.sku ?? '').trim().toUpperCase();
  const category = String(body.category ?? '').trim();
  const channel = String(body.channel ?? 'all').trim();
  const status = String(body.status ?? 'active').trim();
  const description = String(body.description ?? '').trim();
  const price = Number(body.price);
  const costPrice = Number(body.cost_price);
  const stock = Number(body.stock);
  const complianceChecked = body.compliance_checked === true;

  if (name.length < 2 || name.length > 60) {
    fields.name = '商品名称需为 2-60 个字符';
  }
  if (!/^SKU-[A-Z0-9]{4,12}$/.test(sku)) {
    fields.sku = 'SKU 格式必须为 SKU- 加 4-12 位大写字母或数字（如 SKU-PRO901）';
  } else if (state.products.some((p) => p.sku.toUpperCase() === sku && p.id !== existingId)) {
    fields.sku = `SKU ${sku} 已存在，请使用唯一编码`;
  }
  if (!VALID_CATEGORIES.includes(category)) {
    fields.category = `商品分类必须为：${VALID_CATEGORIES.join(' / ')}`;
  }
  if (!VALID_CHANNELS.includes(channel)) {
    fields.channel = '投放渠道必须为 web / app / all';
  }
  if (!VALID_PRODUCT_STATUS.includes(status)) {
    fields.status = '商品状态必须为 active / draft / offline';
  }
  if (!Number.isFinite(price) || price <= 0) {
    fields.price = '售价必须为大于 0 的数字';
  }
  if (!Number.isFinite(costPrice) || costPrice < 0) {
    fields.cost_price = '成本价必须为大于等于 0 的数字';
  }
  const skipDraftMargin = Boolean(existingId && status === 'draft' && state.bugs.product_draft_margin_bypass);
  if (!skipDraftMargin && Number.isFinite(price) && Number.isFinite(costPrice) && price <= costPrice) {
    fields.price = '商品售价必须严格高于成本价';
  }
  if (!Number.isInteger(stock) || stock < 0 || stock > 99999) {
    fields.stock = '库存必须为 0-99999 的整数';
  }
  if (category === '食品' && channel === 'web') {
    fields.channel = '食品类商品需至少支持 App 或全渠道冷链履约（不可仅限 web）';
  }
  if (!complianceChecked) {
    fields.compliance_checked = '请勾选商品质检与合规上架确认';
  }

  if (Object.keys(fields).length) {
    return { ok: false, fields, message: Object.values(fields)[0] };
  }
  return {
    ok: true,
    data: {
      sku,
      name,
      category,
      price,
      cost_price: costPrice,
      stock,
      status,
      channel,
      compliance_checked: complianceChecked,
      description: description || `${category}精选商品 ${name}`,
    },
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function handleAdminProductRoutes(req, res, path, query, body, state) {
  if (path === '/api/admin/products' && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const category = String(query.get('category') || '').trim();
    const status = String(query.get('status') || '').trim();
    const channel = String(query.get('channel') || '').trim();

    const statusCounts = { all: state.products.length, active: 0, draft: 0, offline: 0 };
    for (const p of state.products) {
      if (p.status in statusCounts) statusCounts[p.status] += 1;
    }

    let items = state.products.map((p) => serializeProduct(p));
    if (q) {
      items = items.filter((p) => (
        p.id.toLowerCase().includes(q)
        || p.sku.toLowerCase().includes(q)
        || p.name.toLowerCase().includes(q)
        || p.description.toLowerCase().includes(q)
      ));
    }
    if (category) items = items.filter((p) => p.category === category);
    if (status) items = items.filter((p) => p.status === status);
    if (channel) items = items.filter((p) => p.channel === channel);
    return sendJson(req, res, 200, { items, total: items.length, status_counts: statusCounts });
  }

  if (path === '/api/admin/products' && req.method === 'POST') {
    const check = validateProductPayload(state, body, null);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    const created = {
      id: `P-${state.nextProductSeq}`,
      ...check.data,
      updated_at: nowIso(),
    };
    state.nextProductSeq += 1;
    state.products.unshift(created);
    return sendJson(req, res, 201, { product: serializeProduct(created) });
  }

  const itemMatch = /^\/api\/admin\/products\/([^/]+)$/.exec(path);
  if (itemMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const prod = state.products.find((p) => p.id === itemMatch[1]);
    if (!prod) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
    return sendJson(req, res, 200, { product: serializeProduct(prod) });
  }
  if (itemMatch && req.method === 'PUT') {
    const prod = state.products.find((p) => p.id === itemMatch[1]);
    if (!prod) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
    const check = validateProductPayload(state, body, prod.id);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    Object.assign(prod, check.data, { updated_at: nowIso() });
    return sendJson(req, res, 200, { product: serializeProduct(prod) });
  }
  if (itemMatch && req.method === 'DELETE') {
    const idx = state.products.findIndex((p) => p.id === itemMatch[1]);
    if (idx < 0) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
    const [removed] = state.products.splice(idx, 1);
    return sendJson(req, res, 200, { ok: true, deleted_id: removed.id });
  }
  return null;
}

// ---------- Enterprise Admin Coupon CRUD ----------
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function validateCouponPayload(state, body, existing = null) {
  const fields = {};
  const code = String(body.code ?? '').trim().toUpperCase();
  const title = String(body.title ?? '').trim();
  const faceValue = Number(body.face_value);
  const minThreshold = Number(body.min_threshold);
  const totalQuota = Number(body.total_quota);
  const startDate = String(body.start_date ?? '').trim();
  const endDate = String(body.end_date ?? '').trim();
  const categoryScope = String(body.category_scope ?? 'all').trim();
  const channel = String(body.channel ?? 'all').trim();
  const status = String(body.status ?? 'active').trim();

  if (!/^[A-Z0-9]{4,16}$/.test(code)) {
    fields.code = '券码必须为 4-16 位大写字母或数字';
  } else if (state.coupons.some((c) => c.code.toUpperCase() === code && c.id !== existing?.id)) {
    fields.code = `优惠券码 ${code} 已存在`;
  }
  if (title.length < 2 || title.length > 50) {
    fields.title = '活动名称需为 2-50 个字符';
  }
  if (!Number.isFinite(faceValue) || faceValue <= 0) {
    fields.face_value = '面额必须为大于 0 的数字';
  }
  if (!Number.isFinite(minThreshold) || minThreshold <= 0) {
    fields.min_threshold = '门槛金额必须为大于 0 的数字';
  }
  if (Number.isFinite(faceValue) && Number.isFinite(minThreshold) && minThreshold <= faceValue) {
    fields.min_threshold = '门槛金额必须严格大于面额';
  }
  if (!Number.isInteger(totalQuota) || totalQuota < 1 || totalQuota > 10000) {
    fields.total_quota = '发放总量必须为 1-10000 的整数';
  } else if (existing && !state.bugs.coupon_quota_below_used && totalQuota < existing.used_count) {
    fields.total_quota = `发放总量不能小于已使用数量（${existing.used_count}）`;
  }
  if (!isValidDateStr(startDate)) {
    fields.start_date = '开始日期格式需为 YYYY-MM-DD';
  }
  if (!isValidDateStr(endDate)) {
    fields.end_date = '结束日期格式需为 YYYY-MM-DD';
  }
  if (isValidDateStr(startDate) && isValidDateStr(endDate) && endDate <= startDate) {
    fields.end_date = '有效期结束日期必须晚于开始日期';
  }
  const validScopes = ['all', ...VALID_CATEGORIES];
  if (!validScopes.includes(categoryScope)) {
    fields.category_scope = '适用分类无效';
  }
  if (!VALID_CHANNELS.includes(channel)) {
    fields.channel = '适用渠道必须为 web / app / all';
  }
  if (categoryScope === '食品' && channel === 'web') {
    fields.channel = '食品类优惠券仅支持 app 或 all 渠道投放';
  }
  if (!VALID_COUPON_STATUS.includes(status)) {
    fields.status = '优惠券状态必须为 active / scheduled / disabled';
  }

  if (Object.keys(fields).length) {
    return { ok: false, fields, message: Object.values(fields)[0] };
  }
  return {
    ok: true,
    data: {
      code,
      title,
      face_value: faceValue,
      min_threshold: minThreshold,
      total_quota: totalQuota,
      start_date: startDate,
      end_date: endDate,
      category_scope: categoryScope,
      channel,
      status,
    },
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function handleAdminCouponRoutes(req, res, path, query, body, state) {
  if (path === '/api/admin/coupons' && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const status = String(query.get('status') || '').trim();
    const categoryScope = String(query.get('category_scope') || '').trim();
    const channel = String(query.get('channel') || '').trim();

    const statusCounts = { all: state.coupons.length, active: 0, scheduled: 0, disabled: 0 };
    for (const c of state.coupons) {
      if (c.status in statusCounts) statusCounts[c.status] += 1;
    }

    let items = state.coupons.map((c) => serializeCoupon(c));
    if (q) {
      items = items.filter((c) => (
        c.id.toLowerCase().includes(q)
        || c.code.toLowerCase().includes(q)
        || c.title.toLowerCase().includes(q)
      ));
    }
    if (status) items = items.filter((c) => c.status === status);
    if (categoryScope) items = items.filter((c) => c.category_scope === categoryScope);
    if (channel) items = items.filter((c) => c.channel === channel);
    return sendJson(req, res, 200, { items, total: items.length, status_counts: statusCounts });
  }

  if (path === '/api/admin/coupons' && req.method === 'POST') {
    const check = validateCouponPayload(state, body, null);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    const created = {
      id: `CPN-${state.nextCouponSeq}`,
      ...check.data,
      used_count: 0,
      updated_at: nowIso(),
    };
    state.nextCouponSeq += 1;
    state.coupons.unshift(created);
    return sendJson(req, res, 201, { coupon: serializeCoupon(created) });
  }

  const itemMatch = /^\/api\/admin\/coupons\/([^/]+)$/.exec(path);
  if (itemMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const cpn = state.coupons.find((c) => c.id === itemMatch[1]);
    if (!cpn) return sendError(req, res, 404, 'NOT_FOUND', '优惠券不存在');
    return sendJson(req, res, 200, { coupon: serializeCoupon(cpn) });
  }
  if (itemMatch && req.method === 'PUT') {
    const cpn = state.coupons.find((c) => c.id === itemMatch[1]);
    if (!cpn) return sendError(req, res, 404, 'NOT_FOUND', '优惠券不存在');
    const check = validateCouponPayload(state, body, cpn);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    Object.assign(cpn, check.data, { updated_at: nowIso() });
    return sendJson(req, res, 200, { coupon: serializeCoupon(cpn) });
  }
  if (itemMatch && req.method === 'DELETE') {
    const idx = state.coupons.findIndex((c) => c.id === itemMatch[1]);
    if (idx < 0) return sendError(req, res, 404, 'NOT_FOUND', '优惠券不存在');
    const [removed] = state.coupons.splice(idx, 1);
    return sendJson(req, res, 200, { ok: true, deleted_id: removed.id });
  }
  return null;
}

// ---------- Shipping Address CRUD ----------
function validateAddressPayload(body) {
  const fields = {};
  const receiverName = String(body.receiver_name ?? '').trim();
  const receiverPhone = String(body.receiver_phone ?? '').trim();
  const region = String(body.region ?? '').trim();
  const detailAddress = String(body.detail_address ?? '').trim();
  const tag = String(body.tag ?? '家').trim();
  const isDefault = Boolean(body.is_default);

  if (receiverName.length < 2 || receiverName.length > 30) {
    fields.receiver_name = '收货人姓名需为 2-30 个字符';
  }
  if (!/^1\d{10}$/.test(receiverPhone)) {
    fields.receiver_phone = '请填写有效的 11 位手机号';
  }
  if (region.length < 2 || region.length > 40) {
    fields.region = '请填写所在省市区';
  }
  if (detailAddress.length < 5 || detailAddress.length > 120) {
    fields.detail_address = '详细地址需为 5-120 个字符';
  }
  if (!VALID_ADDRESS_TAGS.includes(tag)) {
    fields.tag = `地址标签必须为：${VALID_ADDRESS_TAGS.join(' / ')}`;
  }

  if (Object.keys(fields).length) {
    return { ok: false, fields, message: Object.values(fields)[0] };
  }
  return {
    ok: true,
    data: {
      receiver_name: receiverName,
      receiver_phone: receiverPhone,
      region,
      detail_address: detailAddress,
      tag,
      is_default: isDefault,
    },
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function handleAddressRoutes(req, res, path, query, body, state, user) {
  if (path === '/api/addresses' && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const tag = String(query.get('tag') || '').trim();
    let items = getUserAddresses(state, user.username).map((a) => ({ ...a }));
    if (q) {
      items = items.filter((a) => (
        a.receiver_name.toLowerCase().includes(q)
        || a.receiver_phone.includes(q)
        || a.region.toLowerCase().includes(q)
        || a.detail_address.toLowerCase().includes(q)
      ));
    }
    if (tag) items = items.filter((a) => a.tag === tag);
    return sendJson(req, res, 200, { items, total: items.length });
  }
  if (path === '/api/addresses' && req.method === 'POST') {
    const check = validateAddressPayload(body);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    const list = getUserAddresses(state, user.username);
    const shouldBeDefault = check.data.is_default || list.length === 0;
    if (shouldBeDefault) {
      for (const a of list) a.is_default = false;
    }
    const created = {
      id: `ADDR-${state.nextAddressSeq}`,
      ...check.data,
      is_default: shouldBeDefault,
      updated_at: nowIso(),
    };
    state.nextAddressSeq += 1;
    list.unshift(created);
    return sendJson(req, res, 201, { address: { ...created } });
  }
  const itemMatch = /^\/api\/addresses\/([^/]+)$/.exec(path);
  if (itemMatch && req.method === 'PUT') {
    const list = getUserAddresses(state, user.username);
    const addr = list.find((a) => a.id === itemMatch[1]);
    if (!addr) return sendError(req, res, 404, 'NOT_FOUND', '收货地址不存在');
    const check = validateAddressPayload(body);
    if (!check.ok) {
      return sendError(req, res, 422, 'VALIDATION', check.message, { fields: check.fields });
    }
    if (check.data.is_default) {
      for (const a of list) a.is_default = false;
    }
    Object.assign(addr, check.data, { updated_at: nowIso() });
    return sendJson(req, res, 200, { address: { ...addr } });
  }
  if (itemMatch && req.method === 'DELETE') {
    const list = getUserAddresses(state, user.username);
    const idx = list.findIndex((a) => a.id === itemMatch[1]);
    if (idx < 0) return sendError(req, res, 404, 'NOT_FOUND', '收货地址不存在');
    const [removed] = list.splice(idx, 1);
    if (removed.is_default && list.length > 0 && !state.bugs.address_delete_default_no_fallback) {
      list[0].is_default = true;
    }
    return sendJson(req, res, 200, { ok: true, deleted_id: removed.id });
  }
  return null;
}

// ---------- Cart & Checkout ----------
function handleCartRoutes(req, res, path, body, state, user) {
  if (path === '/api/cart' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, buildCartSummary(state, user.username));
  }
  if (path === '/api/cart' && req.method === 'DELETE') {
    state.carts.set(user.username, []);
    return sendJson(req, res, 200, buildCartSummary(state, user.username));
  }
  if (path === '/api/cart/items' && req.method === 'POST') {
    return addCartItem(req, res, body, state, user);
  }
  if (path === '/api/cart/select-all' && req.method === 'PATCH') {
    const selected = Boolean(body.selected);
    for (const item of getCart(state, user.username)) item.selected = selected;
    return sendJson(req, res, 200, buildCartSummary(state, user.username));
  }
  const itemMatch = /^\/api\/cart\/items\/([^/]+)$/.exec(path);
  if (itemMatch && req.method === 'PATCH') {
    return updateCartItem(req, res, itemMatch[1], body, state, user);
  }
  if (itemMatch && req.method === 'DELETE') {
    const entries = getCart(state, user.username);
    const idx = entries.findIndex((e) => e.product_id === itemMatch[1]);
    if (idx < 0) return sendError(req, res, 404, 'NOT_FOUND', '购物车中无此商品');
    entries.splice(idx, 1);
    return sendJson(req, res, 200, buildCartSummary(state, user.username));
  }
  return null;
}

function addCartItem(req, res, body, state, user) {
  const productId = String(body.product_id ?? '').trim();
  const qty = Number(body.quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1) {
    return sendError(req, res, 422, 'VALIDATION', '加购数量必须为正整数');
  }
  const prod = state.products.find((p) => p.id === productId);
  if (!prod) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
  if (prod.status !== 'active') return sendError(req, res, 422, 'PRODUCT_UNAVAILABLE', '该商品未上架，无法加入购物车');
  if (prod.stock <= 0) return sendError(req, res, 422, 'OUT_OF_STOCK', '该商品已缺货，无法加入购物车');

  const entries = getCart(state, user.username);
  const existing = entries.find((e) => e.product_id === productId);
  const nextQty = (existing ? existing.quantity : 0) + qty;
  if (!state.bugs.cart_exceed_stock && nextQty > prod.stock) {
    return sendError(req, res, 422, 'EXCEED_STOCK', `超出库存上限，当前最多可购买 ${prod.stock} 件`);
  }
  if (existing) {
    existing.quantity = nextQty;
  } else {
    entries.push({ product_id: productId, quantity: qty, selected: true });
  }
  return sendJson(req, res, 200, buildCartSummary(state, user.username));
}

function updateCartItem(req, res, productId, body, state, user) {
  const entries = getCart(state, user.username);
  const entry = entries.find((e) => e.product_id === productId);
  if (!entry) return sendError(req, res, 404, 'NOT_FOUND', '购物车中无此商品');
  const prod = state.products.find((p) => p.id === productId);
  if (body.quantity !== undefined) {
    const qty = Number(body.quantity);
    if (!Number.isInteger(qty) || qty < 1) {
      return sendError(req, res, 422, 'VALIDATION', '商品数量不能少于 1');
    }
    if (!state.bugs.cart_exceed_stock && prod && qty > prod.stock) {
      return sendError(req, res, 422, 'EXCEED_STOCK', `超出库存上限，当前最多可购买 ${prod.stock} 件`);
    }
    entry.quantity = qty;
  }
  if (body.selected !== undefined) {
    entry.selected = Boolean(body.selected);
  }
  return sendJson(req, res, 200, buildCartSummary(state, user.username));
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function validateOrderInput(state, user, body) {
  let name = String(body.receiver_name ?? '').trim();
  let phone = String(body.receiver_phone ?? '').trim();
  let address = String(body.receiver_address ?? '').trim();
  const addressId = String(body.address_id ?? '').trim();

  if (addressId && (!name || !phone || !address)) {
    const saved = getUserAddresses(state, user.username).find((a) => a.id === addressId);
    if (saved) {
      if (!name) name = saved.receiver_name;
      if (!phone) phone = saved.receiver_phone;
      if (!address) address = `${saved.region} ${saved.detail_address}`.trim();
    }
  }

  const fields = {};
  if (!name) fields.receiver_name = '请填写收货人姓名';
  if (!/^1\d{10}$/.test(phone)) fields.receiver_phone = '请填写有效的 11 位手机号';
  if (address.length < 5) fields.receiver_address = '收货地址不能少于 5 个字符';
  if (Object.keys(fields).length) {
    return { ok: false, fields, message: Object.values(fields)[0] };
  }
  return { ok: true, receiver_name: name, receiver_phone: phone, receiver_address: address, address_id: addressId };
}

function handleCheckoutRoutes(req, res, path, body, state, user) {
  if (path === '/api/checkout/preview' && req.method === 'POST') {
    const selected = buildCartSummary(state, user.username).items.filter((it) => it.selected);
    if (!selected.length) return sendError(req, res, 422, 'EMPTY_SELECTION', '请先在购物车勾选要结算的商品');
    const pricing = computePricing(state, selected, body.coupon_code);
    if (!pricing.ok) return sendError(req, res, pricing.status, pricing.code, pricing.message);
    const { coupon_ref: _ignore, ...publicPricing } = pricing;
    return sendJson(req, res, 200, { items: selected, ...publicPricing });
  }
  if (path === '/api/orders' && req.method === 'POST') {
    return createOrder(req, res, body, state, user);
  }
  return null;
}

function createOrder(req, res, body, state, user) {
  const entries = getCart(state, user.username);
  const selectedEntries = entries.filter((e) => e.selected);
  if (!selectedEntries.length) {
    return sendError(req, res, 422, 'EMPTY_SELECTION', '请先在购物车勾选要结算的商品');
  }
  const input = validateOrderInput(state, user, body);
  if (!input.ok) {
    return sendError(req, res, 422, 'VALIDATION', input.message, { fields: input.fields });
  }

  const orderItems = [];
  for (const entry of selectedEntries) {
    const prod = state.products.find((p) => p.id === entry.product_id);
    if (!prod || prod.stock < entry.quantity) {
      return sendError(req, res, 422, 'EXCEED_STOCK', `${prod ? prod.name : entry.product_id} 库存不足`);
    }
    orderItems.push({
      product_id: prod.id,
      sku: prod.sku,
      name: prod.name,
      category: prod.category,
      price: prod.price,
      quantity: entry.quantity,
      subtotal: prod.price * entry.quantity,
    });
  }

  const pricing = computePricing(state, orderItems, body.coupon_code);
  if (!pricing.ok) return sendError(req, res, pricing.status, pricing.code, pricing.message);

  if (!state.bugs.checkout_no_stock_deduct) {
    for (const item of orderItems) {
      const prod = state.products.find((p) => p.id === item.product_id);
      if (prod) prod.stock -= item.quantity;
    }
  }
  if (pricing.coupon_ref) {
    pricing.coupon_ref.used_count += 1;
    pricing.coupon_ref.updated_at = nowIso();
  }
  state.carts.set(user.username, entries.filter((e) => !e.selected));

  const payableAmount = state.bugs.checkout_coupon_not_applied && pricing.coupon_applied
    ? pricing.items_amount + pricing.shipping_fee
    : pricing.payable_amount;
  const order = {
    id: `ORD-${state.nextOrderSeq}`,
    username: user.username,
    status: 'pending',
    receiver_name: input.receiver_name,
    receiver_phone: input.receiver_phone,
    receiver_address: input.receiver_address,
    items: orderItems,
    items_amount: pricing.items_amount,
    shipping_fee: pricing.shipping_fee,
    coupon_code: pricing.coupon_code,
    coupon_applied: pricing.coupon_applied,
    discount: pricing.discount,
    payable_amount: payableAmount,
    created_at: nowIso(),
    timeline: [{ status: 'pending', label: ORDER_LABELS.pending, at: nowIso() }],
  };
  state.nextOrderSeq += 1;
  state.orders.unshift(order);
  return sendJson(req, res, 201, { order: serializeOrder(state, order) });
}

function restoreOrderStock(state, order) {
  for (const item of order.items) {
    const prod = state.products.find((p) => p.id === item.product_id);
    if (prod) prod.stock += item.quantity;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: example demo server route/validation handler
function handleOrderRoutes(req, res, path, query, state, user) {
  if (path === '/api/orders' && (req.method === 'GET' || req.method === 'HEAD')) {
    const status = String(query.get('status') || '').trim();
    const q = String(query.get('q') || '').trim().toLowerCase();
    if (status && !(status in ORDER_LABELS)) {
      return sendError(req, res, 422, 'VALIDATION', '无效的订单状态筛选值');
    }
    const allMine = state.orders.filter((o) => o.username === user.username);
    const statusCounts = { all: allMine.length, pending: 0, paid: 0, shipped: 0, completed: 0, cancelled: 0, refunded: 0 };
    for (const o of allMine) {
      if (o.status in statusCounts) statusCounts[o.status] += 1;
    }
    let mine = allMine.filter((o) => !status || o.status === status);
    if (q) {
      mine = mine.filter((o) => (
        o.id.toLowerCase().includes(q)
        || o.receiver_name.toLowerCase().includes(q)
        || o.coupon_code.toLowerCase().includes(q)
        || o.items.some((it) => it.name.toLowerCase().includes(q))
      ));
    }
    return sendJson(req, res, 200, {
      items: mine.map((o) => serializeOrder(state, o)),
      total: mine.length,
      status_counts: statusCounts,
    });
  }
  if (path === '/api/admin/orders' && (req.method === 'GET' || req.method === 'HEAD')) {
    const status = String(query.get('status') || '').trim();
    const q = String(query.get('q') || '').trim().toLowerCase();
    const statusCounts = { all: state.orders.length, pending: 0, paid: 0, shipped: 0, completed: 0, cancelled: 0, refunded: 0 };
    for (const o of state.orders) {
      if (o.status in statusCounts) statusCounts[o.status] += 1;
    }
    let list = state.orders.filter((o) => !status || o.status === status);
    if (q) {
      list = list.filter((o) => (
        o.id.toLowerCase().includes(q)
        || o.username.toLowerCase().includes(q)
        || o.receiver_name.toLowerCase().includes(q)
        || o.coupon_code.toLowerCase().includes(q)
      ));
    }
    return sendJson(req, res, 200, {
      items: list.map((o) => serializeOrder(state, o)),
      total: list.length,
      status_counts: statusCounts,
    });
  }
  const detailMatch = /^\/api\/orders\/([^/]+)$/.exec(path);
  if (detailMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const order = state.orders.find((o) => o.id === detailMatch[1] && o.username === user.username);
    if (!order) return sendError(req, res, 404, 'NOT_FOUND', '订单不存在');
    return sendJson(req, res, 200, { order: serializeOrder(state, order) });
  }
  const actionMatch = /^\/api\/orders\/([^/]+)\/(pay|ship|confirm|cancel|refund)$/.exec(path);
  if (actionMatch && req.method === 'POST') {
    return transitionOrder(req, res, actionMatch[1], actionMatch[2], state, user);
  }
  return null;
}

function transitionOrder(req, res, orderId, action, state, user) {
  const order = state.orders.find((o) => o.id === orderId && o.username === user.username);
  if (!order) return sendError(req, res, 404, 'NOT_FOUND', '订单不存在');

  const rules = {
    pay: { from: ['pending'], to: 'paid', restock: false },
    ship: { from: ['paid'], to: 'shipped', restock: false },
    confirm: { from: ['shipped'], to: 'completed', restock: false },
    cancel: {
      from: state.bugs.order_shipped_can_cancel ? ['pending', 'shipped'] : ['pending'],
      to: 'cancelled',
      restock: !state.bugs.order_cancel_no_restock,
    },
    refund: { from: ['paid'], to: 'refunded', restock: true },
  };
  const rule = rules[action];
  if (!rule.from.includes(order.status)) {
    return sendError(req, res, 409, 'ILLEGAL_STATE', `当前状态「${ORDER_LABELS[order.status]}」不允许执行此操作`);
  }
  order.status = rule.to;
  order.timeline.push({ status: rule.to, label: ORDER_LABELS[rule.to], at: nowIso() });
  if (rule.restock) restoreOrderStock(state, order);
  return sendJson(req, res, 200, { order: serializeOrder(state, order) });
}

function serveStatic(req, res, path) {
  const clean = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const full = resolve(WEB, clean);
  const rel = relative(WEB, full);
  if (rel.startsWith('..') || !extname(full)) {
    return sendError(req, res, 404, 'NOT_FOUND', '页面不存在');
  }
  const type = CONTENT_TYPES[extname(full)];
  if (!type) return sendError(req, res, 404, 'NOT_FOUND', '页面不存在');
  try {
    return sendBytes(req, res, 200, type, readFileSync(full));
  } catch {
    return sendError(req, res, 404, 'NOT_FOUND', '页面不存在');
  }
}

function dispatchProtectedApi(req, res, path, query, body, state, currentUser) {
  if (!currentUser) return sendError(req, res, 401, 'UNAUTHENTICATED', '请先登录');
  if (path.startsWith('/api/admin/') && currentUser.role === 'buyer') {
    return sendError(req, res, 403, 'FORBIDDEN', '无权访问管理后台接口');
  }
  if (handleProductRoutes(req, res, path, query, state)) return true;
  if (handleAdminProductRoutes(req, res, path, query, body, state)) return true;
  if (handleAdminCouponRoutes(req, res, path, query, body, state)) return true;
  if (handleAddressRoutes(req, res, path, query, body, state, currentUser)) return true;
  if (handleCartRoutes(req, res, path, body, state, currentUser)) return true;
  if (handleCheckoutRoutes(req, res, path, body, state, currentUser)) return true;
  if (handleOrderRoutes(req, res, path, query, state, currentUser)) return true;
  return sendError(req, res, 404, 'NOT_FOUND', '接口不存在');
}

async function handleRequest(req, res, state) {
  const parsed = new URL(req.url || '/', 'http://127.0.0.1');
  const path = parsed.pathname;
  if (path === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(req, res, 200, { ok: true });
  }

  let body = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      body = parseJsonBody(await readBody(req));
    } catch (err) {
      if (res.headersSent || res.destroyed) return true;
      if (err?.message === 'body_too_large') {
        return sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', '请求体超过最大限制');
      }
      return sendError(req, res, 400, 'BAD_JSON', '请求体必须是有效 JSON 对象');
    }
  }

  if (path.startsWith('/__test_control/')) {
    return handleAdminControlRoutes(req, res, path, body, state);
  }
  const token = extractToken(req);
  const currentUser = token ? (state.sessions.get(token) ?? null) : null;
  if (handleAuthRoutes(req, res, path, parsed.searchParams, body, state, currentUser)) return true;
  if (path.startsWith('/api/')) {
    return dispatchProtectedApi(req, res, path, parsed.searchParams, body, state, currentUser);
  }
  return serveStatic(req, res, path);
}

export function createShopServer({ port = 8792, bugs = 'default', adminKey = '' } = {}) {
  const state = createState(bugs, adminKey);
  const server = createServer((req, res) => {
    void handleRequest(req, res, state);
  });
  return { server, state, port };
}

function parseCliArgs(argv) {
  let port = 8792;
  let bugs = 'default';
  let adminKey = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--bugs' && argv[i + 1]) {
      bugs = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--admin-key' && argv[i + 1]) {
      adminKey = argv[i + 1];
      i += 1;
    }
  }
  return { port, bugs, adminKey };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const { server, state } = createShopServer(args);
  server.listen(args.port, '127.0.0.1', () => {
    const addr = server.address();
    process.stdout.write(`shop-demo listening on http://127.0.0.1:${addr.port} (adminKeyLen=${state.adminKey.length})\n`);
  });
}
