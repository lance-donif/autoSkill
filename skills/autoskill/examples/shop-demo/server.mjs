// Built-in e-commerce simulation target (星选商城) with configurable bug switches for autoSkill blind testing.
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

export const PRODUCTS_SEED = Object.freeze([
  { id: 'P-101', name: '机械键盘 K87', category: '数码', price: 299, stock: 5, description: '热插拔红轴 87 键机械键盘' },
  { id: 'P-102', name: '无线降噪耳机 AirPro', category: '数码', price: 599, stock: 3, description: '主动降噪蓝牙耳机' },
  { id: 'P-201', name: '保温咖啡杯 450ml', category: '家居', price: 79, stock: 8, description: '316 不锈钢真空保温杯' },
  { id: 'P-202', name: '智能台灯 Lite', category: '家居', price: 149, stock: 4, description: '无频闪护眼 LED 书桌台灯' },
  { id: 'P-301', name: '纯棉连帽卫衣', category: '服饰', price: 189, stock: 6, description: '320g 重磅纯棉宽松卫衣' },
  { id: 'P-302', name: '限量联名帆布包', category: '服饰', price: 129, stock: 0, description: '限量款厚帆布托特包（当前缺货）' },
]);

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

export function buildBugMap(spec = 'none') {
  const map = Object.fromEntries(BUG_DEFINITIONS.map((name) => [name, false]));
  if (spec === true || spec === 'all') {
    for (const name of BUG_DEFINITIONS) map[name] = true;
    return map;
  }
  if (!spec || spec === 'none') return map;
  if (typeof spec === 'string') {
    for (const item of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (item in map) map[item] = true;
    }
    return map;
  }
  if (typeof spec === 'object') {
    for (const name of BUG_DEFINITIONS) {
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
  return JSON.parse(text);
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
    carts: new Map(),
    orders: [],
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
  state.carts.clear();
  state.orders = [];
  state.nextOrderSeq = 1001;
}

function getCart(state, username) {
  if (!state.carts.has(username)) state.carts.set(username, []);
  return state.carts.get(username);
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

function computePricing(items, rawCoupon) {
  const itemsAmount = items.reduce((sum, it) => sum + it.subtotal, 0);
  const shippingFee = itemsAmount >= 99 ? 0 : 10;
  const coupon = String(rawCoupon ?? '').trim().toUpperCase();
  if (!coupon) {
    return {
      ok: true,
      items_amount: itemsAmount,
      shipping_fee: shippingFee,
      coupon_code: '',
      coupon_applied: false,
      discount: 0,
      payable_amount: itemsAmount + shippingFee,
    };
  }
  if (coupon !== 'SAVE20') {
    return { ok: false, status: 422, code: 'INVALID_COUPON', message: '优惠券码无效' };
  }
  if (itemsAmount < 100) {
    return { ok: false, status: 422, code: 'COUPON_THRESHOLD', message: '优惠券 SAVE20 需满 100 元可用' };
  }
  return {
    ok: true,
    items_amount: itemsAmount,
    shipping_fee: shippingFee,
    coupon_code: 'SAVE20',
    coupon_applied: true,
    discount: 20,
    payable_amount: Math.max(0, itemsAmount + shippingFee - 20),
  };
}

function applyBugUpdates(state, body) {
  if (body.all === true) {
    state.bugs = buildBugMap('all');
  } else if (body.all === false) {
    state.bugs = buildBugMap('none');
  }
  if (body.bugs && typeof body.bugs === 'object') {
    for (const name of BUG_DEFINITIONS) {
      if (name in body.bugs) state.bugs[name] = Boolean(body.bugs[name]);
    }
  }
  return { bugs: { ...state.bugs } };
}

function handleAdminRoutes(req, res, path, body, state) {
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

function handleProductRoutes(req, res, path, query, state) {
  if (path === '/api/products' && (req.method === 'GET' || req.method === 'HEAD')) {
    const q = String(query.get('q') || '').trim().toLowerCase();
    const category = String(query.get('category') || '').trim();
    const sort = String(query.get('sort') || 'default').trim();
    let items = state.products.map((p) => ({ ...p }));
    if (q && !state.bugs.product_search_ignored) {
      items = items.filter((p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q));
    }
    if (category) {
      items = items.filter((p) => p.category === category);
    }
    if (sort === 'price_asc') {
      items.sort((a, b) => (state.bugs.product_price_sort_broken ? b.price - a.price : a.price - b.price));
    } else if (sort === 'price_desc') {
      items.sort((a, b) => (state.bugs.product_price_sort_broken ? a.price - b.price : b.price - a.price));
    }
    const categories = [...new Set(state.products.map((p) => p.category))];
    return sendJson(req, res, 200, { items, total: items.length, categories });
  }
  const detailMatch = /^\/api\/products\/([^/]+)$/.exec(path);
  if (detailMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const prod = state.products.find((p) => p.id === detailMatch[1]);
    if (!prod) return sendError(req, res, 404, 'NOT_FOUND', '商品不存在');
    return sendJson(req, res, 200, { product: { ...prod } });
  }
  return null;
}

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

function validateOrderInput(body) {
  const name = String(body.receiver_name ?? '').trim();
  const phone = String(body.receiver_phone ?? '').trim();
  const address = String(body.receiver_address ?? '').trim();
  const fields = {};
  if (!name) fields.receiver_name = '请填写收货人姓名';
  if (!/^1\d{10}$/.test(phone)) fields.receiver_phone = '请填写有效的 11 位手机号';
  if (address.length < 5) fields.receiver_address = '收货地址不能少于 5 个字符';
  if (Object.keys(fields).length) {
    const firstMsg = Object.values(fields)[0];
    return { ok: false, fields, message: firstMsg };
  }
  return { ok: true, receiver_name: name, receiver_phone: phone, receiver_address: address };
}

function handleCheckoutRoutes(req, res, path, body, state, user) {
  if (path === '/api/checkout/preview' && req.method === 'POST') {
    const selected = buildCartSummary(state, user.username).items.filter((it) => it.selected);
    if (!selected.length) return sendError(req, res, 422, 'EMPTY_SELECTION', '请先在购物车勾选要结算的商品');
    const pricing = computePricing(selected, body.coupon_code);
    if (!pricing.ok) return sendError(req, res, pricing.status, pricing.code, pricing.message);
    return sendJson(req, res, 200, { items: selected, ...pricing });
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
  const input = validateOrderInput(body);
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
      name: prod.name,
      price: prod.price,
      quantity: entry.quantity,
      subtotal: prod.price * entry.quantity,
    });
  }

  const pricing = computePricing(orderItems, body.coupon_code);
  if (!pricing.ok) return sendError(req, res, pricing.status, pricing.code, pricing.message);

  if (!state.bugs.checkout_no_stock_deduct) {
    for (const item of orderItems) {
      const prod = state.products.find((p) => p.id === item.product_id);
      if (prod) prod.stock -= item.quantity;
    }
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

function handleOrderRoutes(req, res, path, query, state, user) {
  if (path === '/api/orders' && (req.method === 'GET' || req.method === 'HEAD')) {
    const status = String(query.get('status') || '').trim();
    if (status && !(status in ORDER_LABELS)) {
      return sendError(req, res, 422, 'VALIDATION', '无效的订单状态筛选值');
    }
    const mine = state.orders
      .filter((o) => o.username === user.username && (!status || o.status === status))
      .map((o) => serializeOrder(state, o));
    return sendJson(req, res, 200, { items: mine, total: mine.length });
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
  if (handleProductRoutes(req, res, path, query, state)) return true;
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
    } catch {
      return sendError(req, res, 400, 'BAD_JSON', '请求体必须是有效 JSON');
    }
  }

  if (path.startsWith('/__test_control/')) {
    return handleAdminRoutes(req, res, path, body, state);
  }
  const token = extractToken(req);
  const currentUser = token ? (state.sessions.get(token) ?? null) : null;
  if (handleAuthRoutes(req, res, path, parsed.searchParams, body, state, currentUser)) return true;
  if (path.startsWith('/api/')) {
    return dispatchProtectedApi(req, res, path, parsed.searchParams, body, state, currentUser);
  }
  return serveStatic(req, res, path);
}

export function createShopServer({ port = 8792, bugs = 'none', adminKey = '' } = {}) {
  const state = createState(bugs, adminKey);
  const server = createServer((req, res) => {
    void handleRequest(req, res, state);
  });
  return { server, state, port };
}

function parseCliArgs(argv) {
  let port = 8792;
  let bugs = 'none';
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
