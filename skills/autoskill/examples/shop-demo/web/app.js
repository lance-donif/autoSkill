const appEl = document.getElementById('app');
const topbarEl = document.getElementById('topbar');
const userEl = document.getElementById('current-user');
const navCartCountEl = document.getElementById('nav-cart-count');
const toastEl = document.getElementById('toast');
const drawerRoot = document.getElementById('drawer-root');
const modalRoot = document.getElementById('modal-root');

const state = {
  user: null,
  captchaId: '',
  captchaUrl: '',
  products: [],
  categories: [],
  productQuery: { q: '', category: '', sort: 'default' },
  productDetail: null,
  cart: { items: [], selected_count: 0, total_quantity: 0, selected_amount: 0, total_amount: 0 },
  couponCode: '',
  preview: null,
  checkoutError: '',
  selectedAddressId: '',
  orders: [],
  orderFilter: '',
  orderDetail: null,
  loginError: '',
  // Addresses CRUD
  addresses: [],
  addressFilter: { q: '', tag: '' },
  // Admin Products CRUD
  adminProducts: [],
  adminProductCounts: { all: 0, active: 0, draft: 0, offline: 0 },
  adminProductQuery: { q: '', category: '', status: '', channel: '' },
  // Admin Coupons CRUD
  adminCoupons: [],
  adminCouponCounts: { all: 0, active: 0, scheduled: 0, disabled: 0 },
  adminCouponQuery: { q: '', status: '', category_scope: '', channel: '' },
  // Admin Orders
  adminOrders: [],
  adminOrderCounts: { all: 0, pending: 0, paid: 0, shipped: 0, completed: 0, cancelled: 0, refunded: 0 },
  adminOrderQuery: { q: '', status: '' },
};

let toastTimer = null;
function showToast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.className = isError ? 'toast error' : 'toast';
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.message || `请求失败 (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getRoute() {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

function navigate(route) {
  closeDrawer();
  closeModal();
  if (getRoute() === route) {
    void renderRoute();
  } else {
    window.location.hash = `#${route}`;
  }
}

function closeDrawer() {
  drawerRoot.hidden = true;
  drawerRoot.innerHTML = '';
}

function openDrawer({ title, bodyHtml, footerHtml = '', testId = 'side-drawer', onMount = null }) {
  drawerRoot.innerHTML = `
    <div class="drawer-backdrop" data-testid="${esc(testId)}-backdrop">
      <aside class="drawer-panel" role="dialog" aria-modal="true" data-testid="${esc(testId)}">
        <div class="drawer-header">
          <h2 data-testid="drawer-title">${esc(title)}</h2>
          <button type="button" class="btn btn-secondary btn-sm" id="drawer-close-btn" data-testid="drawer-close-btn">关闭</button>
        </div>
        <div class="drawer-body" id="drawer-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="drawer-footer" id="drawer-footer">${footerHtml}</div>` : ''}
      </aside>
    </div>
  `;
  drawerRoot.hidden = false;
  drawerRoot.querySelector('.drawer-backdrop').addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeDrawer();
  });
  document.getElementById('drawer-close-btn').addEventListener('click', closeDrawer);
  if (onMount) onMount(drawerRoot);
}

function closeModal() {
  modalRoot.hidden = true;
  modalRoot.innerHTML = '';
}

function openConfirmModal({ title, message, confirmText = '确认删除', onConfirm }) {
  modalRoot.innerHTML = `
    <div class="modal-backdrop" data-testid="confirm-modal-backdrop">
      <div class="modal-box" role="alertdialog" aria-modal="true" data-testid="confirm-modal">
        <h3>${esc(title)}</h3>
        <p class="muted" data-testid="confirm-modal-message">${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" id="confirm-cancel-btn" data-testid="confirm-delete-cancel">取消</button>
          <button type="button" class="btn btn-danger" id="confirm-ok-btn" data-testid="confirm-delete-ok">${esc(confirmText)}</button>
        </div>
      </div>
    </div>
  `;
  modalRoot.hidden = false;
  modalRoot.querySelector('.modal-backdrop').addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) closeModal();
  });
  document.getElementById('confirm-cancel-btn').addEventListener('click', closeModal);
  document.getElementById('confirm-ok-btn').addEventListener('click', async () => {
    const okBtn = document.getElementById('confirm-ok-btn');
    if (okBtn) okBtn.disabled = true;
    try {
      await onConfirm();
      closeModal();
    } catch (err) {
      showToast(err.message, true);
      if (okBtn) okBtn.disabled = false;
    }
  });
}

function syncNav(route) {
  topbarEl.hidden = !state.user;
  if (state.user) {
    userEl.textContent = `${state.user.display_name} (${state.user.username})`;
    navCartCountEl.textContent = String(state.cart.total_quantity || 0);
  }
  for (const link of document.querySelectorAll('.nav-link')) {
    const href = (link.getAttribute('href') || '').replace(/^#/, '');
    const active = route === href
      || (href === '/products' && route.startsWith('/product/'))
      || (href === '/orders' && route.startsWith('/order/'));
    link.classList.toggle('active', active);
  }
}

async function refreshCaptcha() {
  const data = await api('/api/captcha');
  state.captchaId = data.captcha_id;
  state.captchaUrl = `${data.image_url}&t=${Date.now()}`;
  const img = document.getElementById('captcha-img');
  if (img) img.src = state.captchaUrl;
}

async function refreshCart() {
  if (!state.user) return;
  state.cart = await api('/api/cart');
  navCartCountEl.textContent = String(state.cart.total_quantity || 0);
}

async function loadProducts() {
  const params = new URLSearchParams();
  if (state.productQuery.q) params.set('q', state.productQuery.q);
  if (state.productQuery.category) params.set('category', state.productQuery.category);
  if (state.productQuery.sort && state.productQuery.sort !== 'default') params.set('sort', state.productQuery.sort);
  const data = await api(`/api/products?${params.toString()}`);
  state.products = data.items || [];
  state.categories = data.categories || [];
}

async function loadOrders() {
  const qs = state.orderFilter ? `?status=${encodeURIComponent(state.orderFilter)}` : '';
  const data = await api(`/api/orders${qs}`);
  state.orders = data.items || [];
}

async function loadAddresses() {
  const params = new URLSearchParams();
  if (state.addressFilter.q) params.set('q', state.addressFilter.q);
  if (state.addressFilter.tag) params.set('tag', state.addressFilter.tag);
  const data = await api(`/api/addresses?${params.toString()}`);
  state.addresses = data.items || [];
}

async function loadAdminProducts() {
  const params = new URLSearchParams();
  if (state.adminProductQuery.q) params.set('q', state.adminProductQuery.q);
  if (state.adminProductQuery.category) params.set('category', state.adminProductQuery.category);
  if (state.adminProductQuery.status) params.set('status', state.adminProductQuery.status);
  if (state.adminProductQuery.channel) params.set('channel', state.adminProductQuery.channel);
  const data = await api(`/api/admin/products?${params.toString()}`);
  state.adminProducts = data.items || [];
  state.adminProductCounts = data.status_counts || state.adminProductCounts;
}

async function loadAdminCoupons() {
  const params = new URLSearchParams();
  if (state.adminCouponQuery.q) params.set('q', state.adminCouponQuery.q);
  if (state.adminCouponQuery.status) params.set('status', state.adminCouponQuery.status);
  if (state.adminCouponQuery.category_scope) params.set('category_scope', state.adminCouponQuery.category_scope);
  if (state.adminCouponQuery.channel) params.set('channel', state.adminCouponQuery.channel);
  const data = await api(`/api/admin/coupons?${params.toString()}`);
  state.adminCoupons = data.items || [];
  state.adminCouponCounts = data.status_counts || state.adminCouponCounts;
}

async function loadAdminOrders() {
  const params = new URLSearchParams();
  if (state.adminOrderQuery.q) params.set('q', state.adminOrderQuery.q);
  if (state.adminOrderQuery.status) params.set('status', state.adminOrderQuery.status);
  const data = await api(`/api/admin/orders?${params.toString()}`);
  state.adminOrders = data.items || [];
  state.adminOrderCounts = data.status_counts || state.adminOrderCounts;
}

// ============================================================================
// LOGIN
// ============================================================================
function renderLogin() {
  appEl.innerHTML = `
    <section class="card login-wrap" data-testid="login-page">
      <h1>星选商城登录</h1>
      ${state.loginError ? `<div class="error-box" data-testid="login-error">${esc(state.loginError)}</div>` : ''}
      <form id="login-form" novalidate>
        <div class="field">
          <label for="login-username">账号</label>
          <input class="input" id="login-username" data-testid="login-username" name="username" autocomplete="username" placeholder="请输入账号">
        </div>
        <div class="field">
          <label for="login-password">密码</label>
          <input class="input" id="login-password" data-testid="login-password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码">
        </div>
        <div class="field">
          <label for="captcha-input">验证码</label>
          <div class="captcha-row">
            <img id="captcha-img" class="captcha-img" data-testid="captcha-img" src="${esc(state.captchaUrl)}" alt="图形验证码" width="168" height="56">
            <button type="button" class="btn btn-secondary btn-sm" id="captcha-refresh" data-testid="captcha-refresh">换一张</button>
          </div>
          <input class="input" id="captcha-input" data-testid="captcha-input" name="captcha_code" autocomplete="off" placeholder="请输入图片中的 4 位字符">
        </div>
        <button type="submit" class="btn" id="login-submit" data-testid="login-submit">登录</button>
      </form>
    </section>
  `;
  document.getElementById('captcha-img').addEventListener('click', () => { void refreshCaptcha(); });
  document.getElementById('captcha-refresh').addEventListener('click', () => { void refreshCaptcha(); });
  document.getElementById('login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    state.loginError = '';
    try {
      const res = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({
          username: form.username.value,
          password: form.password.value,
          captcha_id: state.captchaId,
          captcha_code: form.captcha_code.value,
        }),
      });
      state.user = res.user;
      await refreshCart();
      showToast('登录成功');
      navigate('/products');
    } catch (err) {
      state.loginError = err.message;
      await refreshCaptcha();
      renderLogin();
    }
  });
}

// ============================================================================
// BUYER PRODUCTS & DETAIL
// ============================================================================
function renderProducts() {
  const catOptions = ['<option value="">全部分类</option>']
    .concat(state.categories.map((c) => `<option value="${esc(c)}" ${state.productQuery.category === c ? 'selected' : ''}>${esc(c)}</option>`))
    .join('');

  const cards = state.products.length
    ? state.products.map((p) => `
      <article class="product-card" data-testid="product-card" data-product-id="${esc(p.id)}">
        <div>
          <div class="row-gap">
            <span class="badge">${esc(p.category)}</span>
            <span class="muted">${esc(p.sku || '')}</span>
          </div>
          <h3><a href="#/product/${esc(p.id)}" data-testid="product-link-${esc(p.id)}">${esc(p.name)}</a></h3>
          <p class="muted">${esc(p.description)}</p>
        </div>
        <div>
          <div class="price" data-testid="product-price-${esc(p.id)}">¥${p.price}</div>
          <div class="muted" data-testid="product-stock-${esc(p.id)}">库存：${p.stock} 件</div>
          <div class="row-gap" style="margin-top:8px;">
            <a class="btn btn-secondary btn-sm" href="#/product/${esc(p.id)}" data-testid="view-detail-${esc(p.id)}">查看详情</a>
            <button type="button" class="btn btn-sm add-cart-btn" data-id="${esc(p.id)}" data-testid="add-cart-${esc(p.id)}">${p.stock > 0 ? '加入购物车' : '已缺货'}</button>
          </div>
        </div>
      </article>
    `).join('')
    : '<div class="card" data-testid="products-empty">暂无符合条件的商品</div>';

  appEl.innerHTML = `
    <section data-testid="products-page">
      <div class="card">
        <h1>商品浏览与筛选</h1>
        <form id="product-filter-form" class="toolbar">
          <input class="input" id="search-input" data-testid="search-input" placeholder="搜索商品名称 / SKU / 描述" value="${esc(state.productQuery.q)}">
          <select class="select" id="category-select" data-testid="category-select" aria-label="商品分类">${catOptions}</select>
          <select class="select" id="sort-select" data-testid="sort-select" aria-label="价格排序">
            <option value="default" ${state.productQuery.sort === 'default' ? 'selected' : ''}>默认排序</option>
            <option value="price_asc" ${state.productQuery.sort === 'price_asc' ? 'selected' : ''}>价格从低到高</option>
            <option value="price_desc" ${state.productQuery.sort === 'price_desc' ? 'selected' : ''}>价格从高到低</option>
          </select>
          <button type="submit" class="btn" id="search-btn" data-testid="search-btn">搜索</button>
          <button type="button" class="btn btn-secondary" id="reset-filter-btn" data-testid="reset-filter-btn">重置</button>
        </form>
      </div>
      <div class="grid" data-testid="product-grid">${cards}</div>
    </section>
  `;

  document.getElementById('product-filter-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    state.productQuery.q = document.getElementById('search-input').value.trim();
    state.productQuery.category = document.getElementById('category-select').value;
    state.productQuery.sort = document.getElementById('sort-select').value;
    await loadProducts();
    renderProducts();
  });
  document.getElementById('category-select').addEventListener('change', async (ev) => {
    state.productQuery.category = ev.currentTarget.value;
    await loadProducts();
    renderProducts();
  });
  document.getElementById('sort-select').addEventListener('change', async (ev) => {
    state.productQuery.sort = ev.currentTarget.value;
    await loadProducts();
    renderProducts();
  });
  document.getElementById('reset-filter-btn').addEventListener('click', async () => {
    state.productQuery = { q: '', category: '', sort: 'default' };
    await loadProducts();
    renderProducts();
  });
  for (const btn of appEl.querySelectorAll('.add-cart-btn')) {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      try {
        await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ product_id: id, quantity: 1 }) });
        await refreshCart();
        showToast('已加入购物车');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}

function renderProductDetail() {
  const p = state.productDetail;
  if (!p) {
    appEl.innerHTML = '<div class="card">商品不存在 <a href="#/products">返回商品列表</a></div>';
    return;
  }
  appEl.innerHTML = `
    <section class="card" data-testid="product-detail-page">
      <p><a href="#/products" data-testid="back-to-products">← 返回商品列表</a></p>
      <div class="row-gap">
        <span class="badge">${esc(p.category)}</span>
        <span class="muted">SKU：${esc(p.sku || '')}</span>
      </div>
      <h1 data-testid="detail-name">${esc(p.name)}</h1>
      <p data-testid="detail-desc">${esc(p.description)}</p>
      <p class="price" data-testid="detail-price">¥${p.price}</p>
      <p data-testid="detail-stock">当前库存：${p.stock} 件</p>
      <div class="row-gap">
        <label for="detail-qty">购买数量</label>
        <input class="input qty-input" id="detail-qty" data-testid="detail-qty" type="number" value="1">
        <button type="button" class="btn" id="detail-add-cart" data-testid="detail-add-cart">加入购物车</button>
      </div>
    </section>
  `;
  document.getElementById('detail-add-cart').addEventListener('click', async () => {
    const qty = Number(document.getElementById('detail-qty').value);
    try {
      await api('/api/cart/items', { method: 'POST', body: JSON.stringify({ product_id: p.id, quantity: qty }) });
      await refreshCart();
      showToast('已加入购物车');
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

// ============================================================================
// CART & CHECKOUT (with Address Book selection + Dynamic Coupon)
// ============================================================================
function renderCart() {
  const items = state.cart.items || [];
  const allSelected = items.length > 0 && items.every((i) => i.selected);
  const rows = items.map((it) => `
    <tr data-testid="cart-row" data-product-id="${esc(it.product_id)}">
      <td><input type="checkbox" class="cart-check" data-id="${esc(it.product_id)}" data-testid="cart-check-${esc(it.product_id)}" ${it.selected ? 'checked' : ''} aria-label="选择 ${esc(it.name)}"></td>
      <td>${esc(it.name)} <span class="muted">(库存 ${it.stock})</span></td>
      <td data-testid="cart-price-${esc(it.product_id)}">¥${it.price}</td>
      <td>
        <div class="qty-box">
          <button type="button" class="btn btn-secondary btn-sm qty-dec" data-id="${esc(it.product_id)}" data-qty="${it.quantity}" data-testid="cart-dec-${esc(it.product_id)}">-</button>
          <input class="input qty-input qty-val" type="number" value="${it.quantity}" data-id="${esc(it.product_id)}" data-testid="cart-qty-${esc(it.product_id)}" aria-label="数量">
          <button type="button" class="btn btn-secondary btn-sm qty-inc" data-id="${esc(it.product_id)}" data-qty="${it.quantity}" data-testid="cart-inc-${esc(it.product_id)}">+</button>
        </div>
      </td>
      <td data-testid="cart-subtotal-${esc(it.product_id)}">¥${it.subtotal}</td>
      <td><button type="button" class="btn btn-danger btn-sm cart-del" data-id="${esc(it.product_id)}" data-testid="cart-del-${esc(it.product_id)}">删除</button></td>
    </tr>
  `).join('');

  appEl.innerHTML = `
    <section class="card" data-testid="cart-page">
      <h1>购物车</h1>
      ${items.length === 0 ? `
        <div data-testid="cart-empty">
          <p>购物车还是空的，去挑选商品吧。</p>
          <a class="btn" href="#/products" data-testid="cart-go-shop">去逛逛</a>
        </div>
      ` : `
        <div class="row-gap" style="margin-bottom:10px;">
          <label><input type="checkbox" id="cart-select-all" data-testid="cart-select-all" ${allSelected ? 'checked' : ''}> 全选</label>
          <button type="button" class="btn btn-secondary btn-sm" id="cart-clear" data-testid="cart-clear">清空购物车</button>
        </div>
        <div class="table-scroll-wrap">
          <table class="table">
            <thead><tr><th>选择</th><th>商品</th><th>单价</th><th>数量</th><th>小计</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="summary-bar">
          <div>
            <span>总件数：<strong data-testid="cart-total-qty">${state.cart.total_quantity}</strong></span> ·
            <span>已选种类：<strong data-testid="cart-selected-count">${state.cart.selected_count}</strong></span> ·
            <span>全部商品合计：<strong data-testid="cart-total-amount">¥${state.cart.total_amount}</strong></span> ·
            <span>已选应付金额：<strong class="price" data-testid="cart-selected-amount">¥${state.cart.selected_amount}</strong></span>
          </div>
          <button type="button" class="btn" id="cart-go-checkout" data-testid="cart-go-checkout">去结算</button>
        </div>
      `}
    </section>
  `;

  if (!items.length) return;
  document.getElementById('cart-select-all').addEventListener('change', async (ev) => {
    await api('/api/cart/select-all', { method: 'PATCH', body: JSON.stringify({ selected: ev.currentTarget.checked }) });
    await refreshCart();
    renderCart();
  });
  document.getElementById('cart-clear').addEventListener('click', async () => {
    await api('/api/cart', { method: 'DELETE' });
    await refreshCart();
    showToast('购物车已清空');
    renderCart();
  });
  document.getElementById('cart-go-checkout').addEventListener('click', () => navigate('/checkout'));
  for (const box of appEl.querySelectorAll('.cart-check')) {
    box.addEventListener('change', async () => {
      const id = box.getAttribute('data-id');
      await api(`/api/cart/items/${id}`, { method: 'PATCH', body: JSON.stringify({ selected: box.checked }) });
      await refreshCart();
      renderCart();
    });
  }
  const updateQty = async (id, nextQty) => {
    try {
      await api(`/api/cart/items/${id}`, { method: 'PATCH', body: JSON.stringify({ quantity: nextQty }) });
      await refreshCart();
      renderCart();
    } catch (err) {
      showToast(err.message, true);
      await refreshCart();
      renderCart();
    }
  };
  for (const btn of appEl.querySelectorAll('.qty-dec')) {
    btn.addEventListener('click', () => updateQty(btn.getAttribute('data-id'), Number(btn.getAttribute('data-qty')) - 1));
  }
  for (const btn of appEl.querySelectorAll('.qty-inc')) {
    btn.addEventListener('click', () => updateQty(btn.getAttribute('data-id'), Number(btn.getAttribute('data-qty')) + 1));
  }
  for (const inp of appEl.querySelectorAll('.qty-val')) {
    inp.addEventListener('change', () => updateQty(inp.getAttribute('data-id'), Number(inp.value)));
  }
  for (const btn of appEl.querySelectorAll('.cart-del')) {
    btn.addEventListener('click', async () => {
      await api(`/api/cart/items/${btn.getAttribute('data-id')}`, { method: 'DELETE' });
      await refreshCart();
      showToast('已移除商品');
      renderCart();
    });
  }
}

async function loadCheckoutPreview(couponCode) {
  state.checkoutError = '';
  try {
    state.preview = await api('/api/checkout/preview', {
      method: 'POST',
      body: JSON.stringify({ coupon_code: couponCode }),
    });
  } catch (err) {
    state.preview = null;
    state.checkoutError = err.message;
  }
}

function renderCheckout() {
  const selected = (state.cart.items || []).filter((i) => i.selected);
  if (!selected.length) {
    appEl.innerHTML = `
      <section class="card" data-testid="checkout-empty">
        <h1>结算下单</h1>
        <p>请先在购物车勾选要结算的商品。</p>
        <a class="btn" href="#/cart">返回购物车</a>
      </section>
    `;
    return;
  }

  const defaultAddr = state.addresses.find((a) => a.id === state.selectedAddressId)
    || state.addresses.find((a) => a.is_default)
    || state.addresses[0]
    || null;
  if (defaultAddr && !state.selectedAddressId) state.selectedAddressId = defaultAddr.id;

  const pv = state.preview || {
    items_amount: state.cart.selected_amount,
    shipping_fee: state.cart.selected_amount >= 99 ? 0 : 10,
    discount: 0,
    payable_amount: state.cart.selected_amount + (state.cart.selected_amount >= 99 ? 0 : 10),
  };

  const addrPickerHtml = state.addresses.length
    ? `
      <div style="margin-bottom:14px;">
        <div class="row-gap" style="justify-content:space-between;margin-bottom:8px;">
          <strong>快速选择常用收货地址</strong>
          <a href="#/addresses" class="muted">管理收货地址 →</a>
        </div>
        <div class="grid" data-testid="checkout-address-list">
          ${state.addresses.map((a) => `
            <div class="address-card ${a.id === state.selectedAddressId ? 'selected' : ''}" data-testid="checkout-addr-${esc(a.id)}">
              <div>
                <div class="row-gap">
                  <strong>${esc(a.receiver_name)}</strong>
                  <span class="muted">${esc(a.receiver_phone)}</span>
                  <span class="badge">${esc(a.tag)}</span>
                  ${a.is_default ? '<span class="badge active">默认</span>' : ''}
                </div>
                <div class="muted" style="margin-top:4px;">${esc(a.region)} ${esc(a.detail_address)}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm pick-addr-btn" data-id="${esc(a.id)}" data-testid="pick-addr-${esc(a.id)}">
                ${a.id === state.selectedAddressId ? '已选择' : '使用此地址'}
              </button>
            </div>
          `).join('')}
        </div>
      </div>
    `
    : '';

  appEl.innerHTML = `
    <section class="card" data-testid="checkout-page">
      <h1>结算下单</h1>
      ${state.checkoutError ? `<div class="error-box" data-testid="checkout-error">${esc(state.checkoutError)}</div>` : ''}
      <h2>商品清单</h2>
      <div class="table-scroll-wrap">
        <table class="table">
          <thead><tr><th>商品</th><th>分类</th><th>单价</th><th>数量</th><th>小计</th></tr></thead>
          <tbody>${selected.map((it) => `<tr><td>${esc(it.name)}</td><td>${esc(it.category || '')}</td><td>¥${it.price}</td><td>${it.quantity}</td><td>¥${it.subtotal}</td></tr>`).join('')}</tbody>
        </table>
      </div>
      <div class="toolbar" style="margin-top:14px;">
        <input class="input" id="coupon-input" data-testid="coupon-input" placeholder="输入优惠券码（如 SAVE20 / 新建券码）" value="${esc(state.couponCode)}">
        <button type="button" class="btn btn-secondary" id="apply-coupon-btn" data-testid="apply-coupon-btn">应用优惠券</button>
      </div>
      <div class="card" style="background:#f8fafc;">
        <div>商品小计：<strong data-testid="preview-items-amount">¥${pv.items_amount}</strong></div>
        <div>运费：<strong data-testid="preview-shipping">¥${pv.shipping_fee}</strong></div>
        <div>优惠减免：<strong data-testid="preview-discount">-¥${pv.discount}</strong></div>
        <div>预计应付：<strong class="price" data-testid="preview-payable">¥${pv.payable_amount}</strong></div>
      </div>
      ${addrPickerHtml}
      <form id="checkout-form" novalidate>
        <div class="field-grid">
          <div class="field"><label for="receiver-name">收货人姓名</label><input class="input" id="receiver-name" data-testid="receiver-name" name="receiver_name" value="${esc(defaultAddr?.receiver_name || '')}" placeholder="请输入收货人姓名"></div>
          <div class="field"><label for="receiver-phone">手机号</label><input class="input" id="receiver-phone" data-testid="receiver-phone" name="receiver_phone" value="${esc(defaultAddr?.receiver_phone || '')}" placeholder="请输入 11 位手机号"></div>
        </div>
        <div class="field"><label for="receiver-address">收货地址</label><input class="input" id="receiver-address" data-testid="receiver-address" name="receiver_address" value="${esc(defaultAddr ? `${defaultAddr.region} ${defaultAddr.detail_address}` : '')}" placeholder="请输入详细收货地址（不少于 5 个字符）"></div>
        <button type="submit" class="btn" id="submit-order-btn" data-testid="submit-order-btn">提交订单</button>
      </form>
    </section>
  `;

  for (const btn of appEl.querySelectorAll('.pick-addr-btn')) {
    btn.addEventListener('click', () => {
      state.selectedAddressId = btn.getAttribute('data-id');
      renderCheckout();
    });
  }
  document.getElementById('apply-coupon-btn').addEventListener('click', async () => {
    state.couponCode = document.getElementById('coupon-input').value.trim();
    await loadCheckoutPreview(state.couponCode);
    renderCheckout();
  });
  document.getElementById('checkout-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    state.couponCode = document.getElementById('coupon-input').value.trim();
    state.checkoutError = '';
    try {
      const res = await api('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          address_id: state.selectedAddressId,
          receiver_name: form.receiver_name.value,
          receiver_phone: form.receiver_phone.value,
          receiver_address: form.receiver_address.value,
          coupon_code: state.couponCode,
        }),
      });
      state.couponCode = '';
      state.preview = null;
      await refreshCart();
      showToast(`下单成功：${res.order.id}`);
      navigate(`/order/${res.order.id}`);
    } catch (err) {
      state.checkoutError = err.message;
      renderCheckout();
    }
  });
}

// ============================================================================
// BUYER ORDERS & DETAIL
// ============================================================================
function actionButtons(order) {
  const labels = {
    pay: { text: '立即支付', cls: 'btn btn-sm' },
    ship: { text: '模拟发货', cls: 'btn btn-secondary btn-sm' },
    confirm: { text: '确认收货', cls: 'btn btn-sm' },
    refund: { text: '申请退款', cls: 'btn btn-danger btn-sm' },
    cancel: { text: '取消订单', cls: 'btn btn-danger btn-sm' },
  };
  return (order.allowed_actions || []).map((act) => {
    const cfg = labels[act];
    return `<button type="button" class="${cfg.cls} order-act-btn" data-id="${esc(order.id)}" data-act="${act}" data-testid="order-${act}-${esc(order.id)}">${cfg.text}</button>`;
  }).join(' ');
}

function bindOrderActions(container, onDone) {
  for (const btn of container.querySelectorAll('.order-act-btn')) {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-act');
      try {
        await api(`/api/orders/${id}/${act}`, { method: 'POST', body: '{}' });
        showToast('订单状态已更新');
        await onDone();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}

function renderOrders() {
  const statusOptions = [
    ['', '全部状态'],
    ['pending', '待支付'],
    ['paid', '已支付'],
    ['shipped', '已发货'],
    ['completed', '已完成'],
    ['cancelled', '已取消'],
    ['refunded', '已退款'],
  ].map(([val, label]) => `<option value="${val}" ${state.orderFilter === val ? 'selected' : ''}>${label}</option>`).join('');

  const cards = state.orders.length
    ? state.orders.map((o) => `
      <article class="card" data-testid="order-card" data-order-id="${esc(o.id)}">
        <div class="summary-bar" style="margin-top:0;padding-top:0;border-top:0;">
          <div>
            <strong><a href="#/order/${esc(o.id)}" data-testid="order-link-${esc(o.id)}">${esc(o.id)}</a></strong>
            <span class="badge ${esc(o.status)}" data-testid="order-status-${esc(o.id)}">${esc(o.status_label)}</span>
          </div>
          <div class="price" data-testid="order-payable-${esc(o.id)}">实付：¥${o.payable_amount}</div>
        </div>
        <p class="muted">收货人：${esc(o.receiver_name)} ${esc(o.receiver_phone)} · ${esc(o.receiver_address)}</p>
        <p class="muted">商品小计 ¥${o.items_amount} + 运费 ¥${o.shipping_fee} - 优惠 ¥${o.discount}${o.coupon_code ? ` (${esc(o.coupon_code)})` : ''}</p>
        <div class="row-gap">
          <a class="btn btn-secondary btn-sm" href="#/order/${esc(o.id)}" data-testid="order-detail-btn-${esc(o.id)}">查看详情</a>
          ${actionButtons(o)}
        </div>
      </article>
    `).join('')
    : '<div class="card" data-testid="orders-empty">暂无订单记录</div>';

  appEl.innerHTML = `
    <section data-testid="orders-page">
      <div class="card toolbar">
        <h1 style="margin:0;margin-right:auto;">我的订单</h1>
        <select class="select" id="order-status-filter" data-testid="order-status-filter" aria-label="订单状态筛选">${statusOptions}</select>
      </div>
      ${cards}
    </section>
  `;

  document.getElementById('order-status-filter').addEventListener('change', async (ev) => {
    state.orderFilter = ev.currentTarget.value;
    await loadOrders();
    renderOrders();
  });
  bindOrderActions(appEl, async () => {
    await loadOrders();
    renderOrders();
  });
}

function renderOrderDetail() {
  const o = state.orderDetail;
  if (!o) {
    appEl.innerHTML = '<div class="card">订单不存在 <a href="#/orders">返回订单列表</a></div>';
    return;
  }
  appEl.innerHTML = `
    <section class="card" data-testid="order-detail-page">
      <p><a href="#/orders" data-testid="back-to-orders">← 返回订单列表</a></p>
      <div class="summary-bar" style="margin-top:0;padding-top:0;border-top:0;">
        <h1>订单 ${esc(o.id)} <span class="badge ${esc(o.status)}" data-testid="detail-order-status">${esc(o.status_label)}</span></h1>
        <div class="price" data-testid="detail-order-payable">应付金额：¥${o.payable_amount}</div>
      </div>
      <p>收货信息：${esc(o.receiver_name)} / ${esc(o.receiver_phone)} / ${esc(o.receiver_address)}</p>
      <p data-testid="detail-fee-breakdown">商品小计 ¥${o.items_amount} · 运费 ¥${o.shipping_fee} · 优惠券 ${esc(o.coupon_code || '无')} (-¥${o.discount})</p>
      <div class="table-scroll-wrap">
        <table class="table">
          <thead><tr><th>商品</th><th>单价</th><th>数量</th><th>小计</th></tr></thead>
          <tbody>${o.items.map((it) => `<tr><td>${esc(it.name)}</td><td>¥${it.price}</td><td>${it.quantity}</td><td>¥${it.subtotal}</td></tr>`).join('')}</tbody>
        </table>
      </div>
      <div class="row-gap" style="margin-top:14px;">${actionButtons(o)}</div>
      <h3>状态时间轴</h3>
      <ul class="timeline" data-testid="order-timeline">
        ${o.timeline.map((t) => `<li>${esc(t.label)} (${esc(t.at)})</li>`).join('')}
      </ul>
    </section>
  `;
  bindOrderActions(appEl, async () => {
    const res = await api(`/api/orders/${o.id}`);
    state.orderDetail = res.order;
    renderOrderDetail();
  });
}

// ============================================================================
// SHIPPING ADDRESS CRUD (#/addresses)
// ============================================================================
function openAddressDrawer(existing = null) {
  const isEdit = Boolean(existing);
  openDrawer({
    title: isEdit ? `编辑收货地址 (${existing.id})` : '新增收货地址',
    testId: 'address-drawer',
    bodyHtml: `
      <div id="addr-form-error" class="error-box" data-testid="addr-form-error" hidden></div>
      <form id="addr-drawer-form" novalidate>
        <div class="field-grid">
          <div class="field">
            <label for="addr-name">收货人姓名</label>
            <input class="input" id="addr-name" data-testid="addr-name" value="${esc(existing?.receiver_name || '')}" placeholder="2-30个字符">
          </div>
          <div class="field">
            <label for="addr-phone">手机号</label>
            <input class="input" id="addr-phone" data-testid="addr-phone" value="${esc(existing?.receiver_phone || '')}" placeholder="11位手机号">
          </div>
        </div>
        <div class="field-grid">
          <div class="field">
            <label for="addr-region">省市区</label>
            <input class="input" id="addr-region" data-testid="addr-region" value="${esc(existing?.region || '')}" placeholder="如：上海市 浦东新区">
          </div>
          <div class="field">
            <label for="addr-tag">地址标签</label>
            <select class="select" id="addr-tag" data-testid="addr-tag">
              ${['家', '公司', '其他'].map((t) => `<option value="${t}" ${(existing?.tag || '家') === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label for="addr-detail">详细地址</label>
          <textarea class="textarea" id="addr-detail" data-testid="addr-detail" placeholder="街道门牌号，不少于 5 个字符">${esc(existing?.detail_address || '')}</textarea>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" id="addr-default" data-testid="addr-default" ${existing?.is_default ? 'checked' : ''}>
          设为默认收货地址
        </label>
      </form>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="addr-cancel-btn">取消</button>
      <button type="button" class="btn" id="addr-save-btn" data-testid="addr-save-btn">${isEdit ? '保存修改' : '确认新增'}</button>
    `,
    onMount: () => {
      document.getElementById('addr-cancel-btn').addEventListener('click', closeDrawer);
      document.getElementById('addr-save-btn').addEventListener('click', async () => {
        const errBox = document.getElementById('addr-form-error');
        errBox.hidden = true;
        const payload = {
          receiver_name: document.getElementById('addr-name').value.trim(),
          receiver_phone: document.getElementById('addr-phone').value.trim(),
          region: document.getElementById('addr-region').value.trim(),
          detail_address: document.getElementById('addr-detail').value.trim(),
          tag: document.getElementById('addr-tag').value,
          is_default: document.getElementById('addr-default').checked,
        };
        try {
          if (isEdit) {
            await api(`/api/addresses/${existing.id}`, { method: 'PUT', body: JSON.stringify(payload) });
            showToast('收货地址已更新');
          } else {
            await api('/api/addresses', { method: 'POST', body: JSON.stringify(payload) });
            showToast('已新增收货地址');
          }
          closeDrawer();
          await loadAddresses();
          renderAddresses();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.hidden = false;
        }
      });
    },
  });
}

function renderAddresses() {
  const cards = state.addresses.length
    ? state.addresses.map((a) => `
      <article class="address-card" data-testid="address-card-${esc(a.id)}">
        <div>
          <div class="row-gap">
            <strong>${esc(a.receiver_name)}</strong>
            <span class="muted">${esc(a.receiver_phone)}</span>
            <span class="badge">${esc(a.tag)}</span>
            ${a.is_default ? '<span class="badge active" data-testid="addr-default-badge">默认地址</span>' : ''}
          </div>
          <p class="muted" style="margin:6px 0 0;">${esc(a.region)} ${esc(a.detail_address)}</p>
        </div>
        <div class="row-gap">
          <button type="button" class="btn btn-secondary btn-sm addr-edit-btn" data-id="${esc(a.id)}" data-testid="addr-edit-${esc(a.id)}">编辑</button>
          <button type="button" class="btn btn-danger btn-sm addr-del-btn" data-id="${esc(a.id)}" data-testid="addr-del-${esc(a.id)}">删除</button>
        </div>
      </article>
    `).join('')
    : '<div class="card" data-testid="addresses-empty">暂无收货地址</div>';

  appEl.innerHTML = `
    <section data-testid="addresses-page">
      <div class="card">
        <div class="row-gap" style="justify-content:space-between;margin-bottom:12px;">
          <h1 style="margin:0;">收货地址管理</h1>
          <button type="button" class="btn" id="addr-add-btn" data-testid="addr-add-btn">+ 新增收货地址</button>
        </div>
        <form id="addr-filter-form" class="toolbar">
          <input class="input" id="addr-q" data-testid="addr-search-input" placeholder="搜索收货人/手机号/地址" value="${esc(state.addressFilter.q)}">
          <select class="select" id="addr-tag-filter" data-testid="addr-tag-filter">
            <option value="">全部标签</option>
            ${['家', '公司', '其他'].map((t) => `<option value="${t}" ${state.addressFilter.tag === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <button type="submit" class="btn btn-secondary">筛选</button>
        </form>
      </div>
      <div class="grid">${cards}</div>
    </section>
  `;

  document.getElementById('addr-add-btn').addEventListener('click', () => openAddressDrawer(null));
  document.getElementById('addr-filter-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    state.addressFilter.q = document.getElementById('addr-q').value.trim();
    state.addressFilter.tag = document.getElementById('addr-tag-filter').value;
    await loadAddresses();
    renderAddresses();
  });
  for (const btn of appEl.querySelectorAll('.addr-edit-btn')) {
    btn.addEventListener('click', () => {
      const addr = state.addresses.find((a) => a.id === btn.getAttribute('data-id'));
      if (addr) openAddressDrawer(addr);
    });
  }
  for (const btn of appEl.querySelectorAll('.addr-del-btn')) {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const addr = state.addresses.find((a) => a.id === id);
      openConfirmModal({
        title: '确认删除收货地址',
        message: `删除后将无法恢复：${addr?.receiver_name || id}（${addr?.region || ''} ${addr?.detail_address || ''}）`,
        onConfirm: async () => {
          await api(`/api/addresses/${id}`, { method: 'DELETE' });
          showToast('收货地址已删除');
          await loadAddresses();
          renderAddresses();
        },
      });
    });
  }
}

// ============================================================================
// ADMIN PRODUCTS CRUD (Horizontal Scroll + Fixed-Right Action Column + 2-Step Drawer)
// ============================================================================
function openProductDetailDrawer(prod) {
  openDrawer({
    title: `商品详情：${prod.name}`,
    testId: 'admin-product-detail-drawer',
    bodyHtml: `
      <div class="kv-list">
        <div class="kv-key">商品 ID</div><div>${esc(prod.id)}</div>
        <div class="kv-key">SKU 编码</div><div>${esc(prod.sku)}</div>
        <div class="kv-key">商品名称</div><div>${esc(prod.name)}</div>
        <div class="kv-key">所属分类</div><div>${esc(prod.category)}</div>
        <div class="kv-key">销售价</div><div class="price">¥${prod.price}</div>
        <div class="kv-key">成本价</div><div>¥${prod.cost_price}</div>
        <div class="kv-key">毛利率</div><div>${prod.margin_pct}%</div>
        <div class="kv-key">当前库存</div><div>${prod.stock} 件</div>
        <div class="kv-key">投放渠道</div><div>${esc(prod.channel)}</div>
        <div class="kv-key">状态</div><div><span class="badge ${esc(prod.status)}">${esc(prod.status)}</span></div>
        <div class="kv-key">合规确认</div><div>${prod.compliance_checked ? '已确认' : '未确认'}</div>
        <div class="kv-key">商品描述</div><div>${esc(prod.description)}</div>
        <div class="kv-key">更新时间</div><div>${esc(prod.updated_at)}</div>
      </div>
    `,
    footerHtml: `<button type="button" class="btn btn-secondary" id="pd-close-btn">关闭</button>`,
    onMount: () => {
      document.getElementById('pd-close-btn').addEventListener('click', closeDrawer);
    },
  });
}

function openProductFormDrawer(existing = null) {
  const isEdit = Boolean(existing);
  const draft = {
    name: existing?.name || '',
    sku: existing?.sku || '',
    category: existing?.category || '数码',
    channel: existing?.channel || 'all',
    status: existing?.status || 'active',
    description: existing?.description || '',
    price: existing?.price ?? '',
    cost_price: existing?.cost_price ?? '',
    stock: existing?.stock ?? 10,
    compliance_checked: existing ? Boolean(existing.compliance_checked) : false,
  };
  let step = 1;

  const renderStep = () => {
    const step1Html = `
      <div class="field-grid">
        <div class="field">
          <label for="pf-name">商品名称 *</label>
          <input class="input" id="pf-name" data-testid="pf-name" value="${esc(draft.name)}" placeholder="2-60个字符">
        </div>
        <div class="field">
          <label for="pf-sku">SKU 编码 *</label>
          <input class="input" id="pf-sku" data-testid="pf-sku" value="${esc(draft.sku)}" placeholder="SKU- 加 4-12 位大写字母数字">
        </div>
      </div>
      <div class="field-grid">
        <div class="field">
          <label for="pf-category">商品分类 *</label>
          <select class="select" id="pf-category" data-testid="pf-category">
            ${['数码', '家居', '服饰', '食品'].map((c) => `<option value="${c}" ${draft.category === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="pf-channel">投放渠道 *</label>
          <select class="select" id="pf-channel" data-testid="pf-channel">
            ${[['all', '全渠道 (all)'], ['web', '仅网页 (web)'], ['app', '仅App (app)']].map(([v, l]) => `<option value="${v}" ${draft.channel === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <span class="field-hint">食品类商品不可仅限 web 渠道</span>
        </div>
      </div>
      <div class="field">
        <label for="pf-status">上架状态</label>
        <select class="select" id="pf-status" data-testid="pf-status">
          ${[['active', '在售 (active)'], ['draft', '草稿 (draft)'], ['offline', '已下架 (offline)']].map(([v, l]) => `<option value="${v}" ${draft.status === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label for="pf-desc">商品简介</label>
        <textarea class="textarea" id="pf-desc" data-testid="pf-desc" placeholder="商品核心卖点说明">${esc(draft.description)}</textarea>
      </div>
    `;

    const step2Html = `
      <div class="field-grid">
        <div class="field">
          <label for="pf-price">销售价 (¥) *</label>
          <input class="input" id="pf-price" data-testid="pf-price" type="number" step="0.01" value="${esc(draft.price)}" placeholder="须严格高于成本价">
        </div>
        <div class="field">
          <label for="pf-cost">成本价 (¥) *</label>
          <input class="input" id="pf-cost" data-testid="pf-cost" type="number" step="0.01" value="${esc(draft.cost_price)}" placeholder=">= 0">
        </div>
      </div>
      <div class="field">
        <label for="pf-stock">可售库存 (件) *</label>
        <input class="input" id="pf-stock" data-testid="pf-stock" type="number" value="${esc(draft.stock)}" placeholder="0 - 99999 整数">
      </div>
      <label class="checkbox-row" style="margin-top:8px;">
        <input type="checkbox" id="pf-compliance" data-testid="pf-compliance" ${draft.compliance_checked ? 'checked' : ''}>
        已核验商品质检报告与价格合规条款（必填）
      </label>
    `;

    openDrawer({
      title: isEdit ? `编辑商品 (${existing.id})` : '新建商品（分步校验）',
      testId: 'admin-product-form-drawer',
      bodyHtml: `
        <div class="step-bar">
          <div class="step-pill ${step === 1 ? 'active' : ''}">1. 基础属性与渠道</div>
          <div class="step-pill ${step === 2 ? 'active' : ''}">2. 价格库存与合规</div>
        </div>
        <div id="pf-error" class="error-box" data-testid="pf-error" hidden></div>
        <div id="pf-step-body">${step === 1 ? step1Html : step2Html}</div>
      `,
      footerHtml: step === 1
        ? `
          <button type="button" class="btn btn-secondary" id="pf-cancel-btn">取消</button>
          <button type="button" class="btn" id="pf-next-btn" data-testid="pf-next-btn">下一步：价格与合规</button>
        `
        : `
          <button type="button" class="btn btn-secondary" id="pf-prev-btn" data-testid="pf-prev-btn">上一步</button>
          <button type="button" class="btn" id="pf-submit-btn" data-testid="pf-submit-btn">${isEdit ? '保存商品' : '提交新建'}</button>
        `,
      onMount: () => {
        const showErr = (msg) => {
          const box = document.getElementById('pf-error');
          box.textContent = msg;
          box.hidden = false;
        };
        if (step === 1) {
          document.getElementById('pf-cancel-btn').addEventListener('click', closeDrawer);
          document.getElementById('pf-next-btn').addEventListener('click', () => {
            draft.name = document.getElementById('pf-name').value.trim();
            draft.sku = document.getElementById('pf-sku').value.trim().toUpperCase();
            draft.category = document.getElementById('pf-category').value;
            draft.channel = document.getElementById('pf-channel').value;
            draft.status = document.getElementById('pf-status').value;
            draft.description = document.getElementById('pf-desc').value.trim();
            if (draft.name.length < 2) return showErr('商品名称需至少 2 个字符');
            if (!/^SKU-[A-Z0-9]{4,12}$/.test(draft.sku)) return showErr('SKU 格式必须为 SKU- 加 4-12 位大写字母或数字');
            if (draft.category === '食品' && draft.channel === 'web') return showErr('食品类商品不可仅限 web 渠道');
            step = 2;
            renderStep();
          });
        } else {
          document.getElementById('pf-prev-btn').addEventListener('click', () => {
            draft.price = document.getElementById('pf-price').value;
            draft.cost_price = document.getElementById('pf-cost').value;
            draft.stock = document.getElementById('pf-stock').value;
            draft.compliance_checked = document.getElementById('pf-compliance').checked;
            step = 1;
            renderStep();
          });
          document.getElementById('pf-submit-btn').addEventListener('click', async () => {
            draft.price = Number(document.getElementById('pf-price').value);
            draft.cost_price = Number(document.getElementById('pf-cost').value);
            draft.stock = Number(document.getElementById('pf-stock').value);
            draft.compliance_checked = document.getElementById('pf-compliance').checked;
            try {
              if (isEdit) {
                await api(`/api/admin/products/${existing.id}`, { method: 'PUT', body: JSON.stringify(draft) });
                showToast('商品已更新');
              } else {
                await api('/api/admin/products', { method: 'POST', body: JSON.stringify(draft) });
                showToast('新建商品成功');
              }
              closeDrawer();
              await loadAdminProducts();
              renderAdminProducts();
            } catch (err) {
              showErr(err.message);
            }
          });
        }
      },
    });
  };
  renderStep();
}

function renderAdminProducts() {
  const c = state.adminProductCounts;
  const tabs = [
    ['', `全部 (${c.all || 0})`],
    ['active', `在售 (${c.active || 0})`],
    ['draft', `草稿 (${c.draft || 0})`],
    ['offline', `已下架 (${c.offline || 0})`],
  ];
  const rows = state.adminProducts.length
    ? state.adminProducts.map((p) => `
      <tr data-testid="admin-prod-row-${esc(p.id)}">
        <td>${esc(p.id)}</td>
        <td><code>${esc(p.sku)}</code></td>
        <td><strong>${esc(p.name)}</strong></td>
        <td><span class="badge">${esc(p.category)}</span></td>
        <td>¥${p.price}</td>
        <td>¥${p.cost_price}</td>
        <td>${p.margin_pct}%</td>
        <td>${p.stock}</td>
        <td>${esc(p.channel)}</td>
        <td><span class="badge ${esc(p.status)}">${esc(p.status)}</span></td>
        <td class="muted">${esc(p.updated_at.slice(0, 19).replace('T', ' '))}</td>
        <td class="col-fixed-right">
          <div class="row-gap">
            <button type="button" class="btn btn-secondary btn-sm ap-view-btn" data-id="${esc(p.id)}" data-testid="ap-view-${esc(p.id)}">详情</button>
            <button type="button" class="btn btn-secondary btn-sm ap-edit-btn" data-id="${esc(p.id)}" data-testid="ap-edit-${esc(p.id)}">编辑</button>
            <button type="button" class="btn btn-danger btn-sm ap-del-btn" data-id="${esc(p.id)}" data-testid="ap-del-${esc(p.id)}">删除</button>
          </div>
        </td>
      </tr>
    `).join('')
    : '<tr><td colspan="12" class="muted" style="text-align:center;padding:20px;">暂无符合条件的商品</td></tr>';

  appEl.innerHTML = `
    <section class="card" data-testid="admin-products-page">
      <div class="row-gap" style="justify-content:space-between;margin-bottom:12px;">
        <h1 style="margin:0;">后台商品管理</h1>
        <button type="button" class="btn" id="ap-create-btn" data-testid="ap-create-btn">+ 新建商品</button>
      </div>
      <div class="tabs-bar" data-testid="ap-status-tabs">
        ${tabs.map(([val, label]) => `<button type="button" class="tab-btn ap-tab ${state.adminProductQuery.status === val ? 'active' : ''}" data-status="${val}" data-testid="ap-tab-${val || 'all'}">${label}</button>`).join('')}
      </div>
      <form id="ap-filter-form" class="toolbar">
        <input class="input" id="ap-q" data-testid="ap-search-input" placeholder="搜索 ID / SKU / 名称" value="${esc(state.adminProductQuery.q)}">
        <select class="select" id="ap-cat" data-testid="ap-cat-select">
          <option value="">全部分类</option>
          ${['数码', '家居', '服饰', '食品'].map((cat) => `<option value="${cat}" ${state.adminProductQuery.category === cat ? 'selected' : ''}>${cat}</option>`).join('')}
        </select>
        <select class="select" id="ap-channel" data-testid="ap-channel-select">
          <option value="">全部渠道</option>
          ${['all', 'web', 'app'].map((ch) => `<option value="${ch}" ${state.adminProductQuery.channel === ch ? 'selected' : ''}>${ch}</option>`).join('')}
        </select>
        <button type="submit" class="btn btn-secondary" data-testid="ap-filter-btn">查询</button>
      </form>
      <div class="table-scroll-wrap" data-testid="ap-table-wrap">
        <table class="table table-wide">
          <thead>
            <tr>
              <th>ID</th><th>SKU</th><th>商品名称</th><th>分类</th><th>售价</th><th>成本价</th><th>毛利率</th><th>库存</th><th>渠道</th><th>状态</th><th>更新时间</th>
              <th class="col-fixed-right">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;

  document.getElementById('ap-create-btn').addEventListener('click', () => openProductFormDrawer(null));
  for (const tab of appEl.querySelectorAll('.ap-tab')) {
    tab.addEventListener('click', async () => {
      state.adminProductQuery.status = tab.getAttribute('data-status');
      await loadAdminProducts();
      renderAdminProducts();
    });
  }
  document.getElementById('ap-filter-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    state.adminProductQuery.q = document.getElementById('ap-q').value.trim();
    state.adminProductQuery.category = document.getElementById('ap-cat').value;
    state.adminProductQuery.channel = document.getElementById('ap-channel').value;
    await loadAdminProducts();
    renderAdminProducts();
  });
  for (const btn of appEl.querySelectorAll('.ap-view-btn')) {
    btn.addEventListener('click', () => {
      const p = state.adminProducts.find((item) => item.id === btn.getAttribute('data-id'));
      if (p) openProductDetailDrawer(p);
    });
  }
  for (const btn of appEl.querySelectorAll('.ap-edit-btn')) {
    btn.addEventListener('click', () => {
      const p = state.adminProducts.find((item) => item.id === btn.getAttribute('data-id'));
      if (p) openProductFormDrawer(p);
    });
  }
  for (const btn of appEl.querySelectorAll('.ap-del-btn')) {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const p = state.adminProducts.find((item) => item.id === id);
      openConfirmModal({
        title: '确认删除商品',
        message: `确定永久删除商品「${p?.name || id}」(${p?.sku || ''}) 吗？`,
        onConfirm: async () => {
          await api(`/api/admin/products/${id}`, { method: 'DELETE' });
          showToast('商品已删除');
          await loadAdminProducts();
          renderAdminProducts();
        },
      });
    });
  }
}

// ============================================================================
// ADMIN COUPONS CRUD (Horizontal Scroll + Fixed-Right Action Column + 2-Step Drawer)
// ============================================================================
function openCouponDetailDrawer(cpn) {
  openDrawer({
    title: `优惠券详情：${cpn.code}`,
    testId: 'admin-coupon-detail-drawer',
    bodyHtml: `
      <div class="kv-list">
        <div class="kv-key">券 ID</div><div>${esc(cpn.id)}</div>
        <div class="kv-key">券码</div><div><code>${esc(cpn.code)}</code></div>
        <div class="kv-key">活动名称</div><div>${esc(cpn.title)}</div>
        <div class="kv-key">面额</div><div class="price">¥${cpn.face_value}</div>
        <div class="kv-key">门槛金额</div><div>满 ¥${cpn.min_threshold} 可用</div>
        <div class="kv-key">发放总量</div><div>${cpn.total_quota}</div>
        <div class="kv-key">已用 / 剩余</div><div>${cpn.used_count} / ${cpn.remaining_quota}</div>
        <div class="kv-key">适用分类</div><div>${esc(cpn.category_scope)}</div>
        <div class="kv-key">投放渠道</div><div>${esc(cpn.channel)}</div>
        <div class="kv-key">有效期</div><div>${esc(cpn.start_date)} ~ ${esc(cpn.end_date)}</div>
        <div class="kv-key">状态</div><div><span class="badge ${esc(cpn.status)}">${esc(cpn.status)}</span></div>
      </div>
    `,
    footerHtml: `<button type="button" class="btn btn-secondary" id="cd-close-btn">关闭</button>`,
    onMount: () => {
      document.getElementById('cd-close-btn').addEventListener('click', closeDrawer);
    },
  });
}

function openCouponFormDrawer(existing = null) {
  const isEdit = Boolean(existing);
  const draft = {
    code: existing?.code || '',
    title: existing?.title || '',
    category_scope: existing?.category_scope || 'all',
    channel: existing?.channel || 'all',
    status: existing?.status || 'active',
    face_value: existing?.face_value ?? '',
    min_threshold: existing?.min_threshold ?? '',
    total_quota: existing?.total_quota ?? 100,
    start_date: existing?.start_date || '2026-01-01',
    end_date: existing?.end_date || '2027-12-31',
  };
  let step = 1;

  const renderStep = () => {
    const step1Html = `
      <div class="field-grid">
        <div class="field">
          <label for="cf-code">优惠券码 *</label>
          <input class="input" id="cf-code" data-testid="cf-code" value="${esc(draft.code)}" placeholder="4-16位大写字母数字">
        </div>
        <div class="field">
          <label for="cf-status">活动状态</label>
          <select class="select" id="cf-status" data-testid="cf-status">
            ${[['active', '进行中 (active)'], ['scheduled', '待开始 (scheduled)'], ['disabled', '已停用 (disabled)']].map(([v, l]) => `<option value="${v}" ${draft.status === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="field">
        <label for="cf-title">活动名称 *</label>
        <input class="input" id="cf-title" data-testid="cf-title" value="${esc(draft.title)}" placeholder="2-50个字符">
      </div>
      <div class="field-grid">
        <div class="field">
          <label for="cf-scope">适用分类 *</label>
          <select class="select" id="cf-scope" data-testid="cf-scope">
            ${[['all', '全部分类 (all)'], ['数码', '数码'], ['家居', '家居'], ['服饰', '服饰'], ['食品', '食品']].map(([v, l]) => `<option value="${v}" ${draft.category_scope === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="cf-channel">投放渠道 *</label>
          <select class="select" id="cf-channel" data-testid="cf-channel">
            ${[['all', '全渠道 (all)'], ['web', '仅网页 (web)'], ['app', '仅App (app)']].map(([v, l]) => `<option value="${v}" ${draft.channel === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <span class="field-hint">食品类优惠券仅支持 app 或 all 渠道</span>
        </div>
      </div>
    `;

    const step2Html = `
      <div class="field-grid">
        <div class="field">
          <label for="cf-face">面额 (¥) *</label>
          <input class="input" id="cf-face" data-testid="cf-face" type="number" step="0.01" value="${esc(draft.face_value)}" placeholder="大于 0">
        </div>
        <div class="field">
          <label for="cf-threshold">门槛金额 (¥) *</label>
          <input class="input" id="cf-threshold" data-testid="cf-threshold" type="number" step="0.01" value="${esc(draft.min_threshold)}" placeholder="须严格大于面额">
        </div>
      </div>
      <div class="field">
        <label for="cf-quota">发放总量 (1-10000) *</label>
        <input class="input" id="cf-quota" data-testid="cf-quota" type="number" value="${esc(draft.total_quota)}" placeholder="1-10000 整数">
      </div>
      <div class="field-grid">
        <div class="field">
          <label for="cf-start">开始日期 *</label>
          <input class="input" id="cf-start" data-testid="cf-start" type="date" value="${esc(draft.start_date)}">
        </div>
        <div class="field">
          <label for="cf-end">结束日期 *</label>
          <input class="input" id="cf-end" data-testid="cf-end" type="date" value="${esc(draft.end_date)}">
          <span class="field-hint">结束日期必须晚于开始日期</span>
        </div>
      </div>
    `;

    openDrawer({
      title: isEdit ? `编辑优惠券 (${existing.code})` : '新建优惠券（分步校验）',
      testId: 'admin-coupon-form-drawer',
      bodyHtml: `
        <div class="step-bar">
          <div class="step-pill ${step === 1 ? 'active' : ''}">1. 券码与渠道范围</div>
          <div class="step-pill ${step === 2 ? 'active' : ''}">2. 门槛金额与周期</div>
        </div>
        <div id="cf-error" class="error-box" data-testid="cf-error" hidden></div>
        <div id="cf-step-body">${step === 1 ? step1Html : step2Html}</div>
      `,
      footerHtml: step === 1
        ? `
          <button type="button" class="btn btn-secondary" id="cf-cancel-btn">取消</button>
          <button type="button" class="btn" id="cf-next-btn" data-testid="cf-next-btn">下一步：金额与周期</button>
        `
        : `
          <button type="button" class="btn btn-secondary" id="cf-prev-btn" data-testid="cf-prev-btn">上一步</button>
          <button type="button" class="btn" id="cf-submit-btn" data-testid="cf-submit-btn">${isEdit ? '保存优惠券' : '提交新建'}</button>
        `,
      onMount: () => {
        const showErr = (msg) => {
          const box = document.getElementById('cf-error');
          box.textContent = msg;
          box.hidden = false;
        };
        if (step === 1) {
          document.getElementById('cf-cancel-btn').addEventListener('click', closeDrawer);
          document.getElementById('cf-next-btn').addEventListener('click', () => {
            draft.code = document.getElementById('cf-code').value.trim().toUpperCase();
            draft.title = document.getElementById('cf-title').value.trim();
            draft.category_scope = document.getElementById('cf-scope').value;
            draft.channel = document.getElementById('cf-channel').value;
            draft.status = document.getElementById('cf-status').value;
            if (!/^[A-Z0-9]{4,16}$/.test(draft.code)) return showErr('券码必须为 4-16 位大写字母或数字');
            if (draft.title.length < 2) return showErr('活动名称需至少 2 个字符');
            if (draft.category_scope === '食品' && draft.channel === 'web') return showErr('食品类优惠券仅支持 app 或 all 渠道');
            step = 2;
            renderStep();
          });
        } else {
          document.getElementById('cf-prev-btn').addEventListener('click', () => {
            draft.face_value = document.getElementById('cf-face').value;
            draft.min_threshold = document.getElementById('cf-threshold').value;
            draft.total_quota = document.getElementById('cf-quota').value;
            draft.start_date = document.getElementById('cf-start').value;
            draft.end_date = document.getElementById('cf-end').value;
            step = 1;
            renderStep();
          });
          document.getElementById('cf-submit-btn').addEventListener('click', async () => {
            draft.face_value = Number(document.getElementById('cf-face').value);
            draft.min_threshold = Number(document.getElementById('cf-threshold').value);
            draft.total_quota = Number(document.getElementById('cf-quota').value);
            draft.start_date = document.getElementById('cf-start').value;
            draft.end_date = document.getElementById('cf-end').value;
            try {
              if (isEdit) {
                await api(`/api/admin/coupons/${existing.id}`, { method: 'PUT', body: JSON.stringify(draft) });
                showToast('优惠券已更新');
              } else {
                await api('/api/admin/coupons', { method: 'POST', body: JSON.stringify(draft) });
                showToast('新建优惠券成功');
              }
              closeDrawer();
              await loadAdminCoupons();
              renderAdminCoupons();
            } catch (err) {
              showErr(err.message);
            }
          });
        }
      },
    });
  };
  renderStep();
}

function renderAdminCoupons() {
  const c = state.adminCouponCounts;
  const tabs = [
    ['', `全部 (${c.all || 0})`],
    ['active', `进行中 (${c.active || 0})`],
    ['scheduled', `待开始 (${c.scheduled || 0})`],
    ['disabled', `已停用 (${c.disabled || 0})`],
  ];
  const rows = state.adminCoupons.length
    ? state.adminCoupons.map((cpn) => `
      <tr data-testid="admin-cpn-row-${esc(cpn.id)}">
        <td>${esc(cpn.id)}</td>
        <td><code>${esc(cpn.code)}</code></td>
        <td><strong>${esc(cpn.title)}</strong></td>
        <td>¥${cpn.face_value}</td>
        <td>满 ¥${cpn.min_threshold}</td>
        <td>${cpn.total_quota}</td>
        <td>${cpn.used_count} / ${cpn.remaining_quota}</td>
        <td><span class="badge">${esc(cpn.category_scope)}</span></td>
        <td>${esc(cpn.channel)}</td>
        <td class="muted">${esc(cpn.start_date)} ~ ${esc(cpn.end_date)}</td>
        <td><span class="badge ${esc(cpn.status)}">${esc(cpn.status)}</span></td>
        <td class="col-fixed-right">
          <div class="row-gap">
            <button type="button" class="btn btn-secondary btn-sm ac-view-btn" data-id="${esc(cpn.id)}" data-testid="ac-view-${esc(cpn.id)}">详情</button>
            <button type="button" class="btn btn-secondary btn-sm ac-edit-btn" data-id="${esc(cpn.id)}" data-testid="ac-edit-${esc(cpn.id)}">编辑</button>
            <button type="button" class="btn btn-danger btn-sm ac-del-btn" data-id="${esc(cpn.id)}" data-testid="ac-del-${esc(cpn.id)}">删除</button>
          </div>
        </td>
      </tr>
    `).join('')
    : '<tr><td colspan="12" class="muted" style="text-align:center;padding:20px;">暂无符合条件的优惠券</td></tr>';

  appEl.innerHTML = `
    <section class="card" data-testid="admin-coupons-page">
      <div class="row-gap" style="justify-content:space-between;margin-bottom:12px;">
        <h1 style="margin:0;">优惠券与活动管理</h1>
        <button type="button" class="btn" id="ac-create-btn" data-testid="ac-create-btn">+ 新建优惠券</button>
      </div>
      <div class="tabs-bar" data-testid="ac-status-tabs">
        ${tabs.map(([val, label]) => `<button type="button" class="tab-btn ac-tab ${state.adminCouponQuery.status === val ? 'active' : ''}" data-status="${val}" data-testid="ac-tab-${val || 'all'}">${label}</button>`).join('')}
      </div>
      <form id="ac-filter-form" class="toolbar">
        <input class="input" id="ac-q" data-testid="ac-search-input" placeholder="搜索 ID / 券码 / 活动名称" value="${esc(state.adminCouponQuery.q)}">
        <select class="select" id="ac-scope" data-testid="ac-scope-select">
          <option value="">全部适用分类</option>
          ${['all', '数码', '家居', '服饰', '食品'].map((sc) => `<option value="${sc}" ${state.adminCouponQuery.category_scope === sc ? 'selected' : ''}>${sc}</option>`).join('')}
        </select>
        <select class="select" id="ac-channel" data-testid="ac-channel-select">
          <option value="">全部渠道</option>
          ${['all', 'web', 'app'].map((ch) => `<option value="${ch}" ${state.adminCouponQuery.channel === ch ? 'selected' : ''}>${ch}</option>`).join('')}
        </select>
        <button type="submit" class="btn btn-secondary" data-testid="ac-filter-btn">查询</button>
      </form>
      <div class="table-scroll-wrap" data-testid="ac-table-wrap">
        <table class="table table-wide">
          <thead>
            <tr>
              <th>ID</th><th>券码</th><th>活动名称</th><th>面额</th><th>门槛</th><th>发放量</th><th>已用/剩余</th><th>适用分类</th><th>渠道</th><th>有效期</th><th>状态</th>
              <th class="col-fixed-right">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;

  document.getElementById('ac-create-btn').addEventListener('click', () => openCouponFormDrawer(null));
  for (const tab of appEl.querySelectorAll('.ac-tab')) {
    tab.addEventListener('click', async () => {
      state.adminCouponQuery.status = tab.getAttribute('data-status');
      await loadAdminCoupons();
      renderAdminCoupons();
    });
  }
  document.getElementById('ac-filter-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    state.adminCouponQuery.q = document.getElementById('ac-q').value.trim();
    state.adminCouponQuery.category_scope = document.getElementById('ac-scope').value;
    state.adminCouponQuery.channel = document.getElementById('ac-channel').value;
    await loadAdminCoupons();
    renderAdminCoupons();
  });
  for (const btn of appEl.querySelectorAll('.ac-view-btn')) {
    btn.addEventListener('click', () => {
      const cpn = state.adminCoupons.find((item) => item.id === btn.getAttribute('data-id'));
      if (cpn) openCouponDetailDrawer(cpn);
    });
  }
  for (const btn of appEl.querySelectorAll('.ac-edit-btn')) {
    btn.addEventListener('click', () => {
      const cpn = state.adminCoupons.find((item) => item.id === btn.getAttribute('data-id'));
      if (cpn) openCouponFormDrawer(cpn);
    });
  }
  for (const btn of appEl.querySelectorAll('.ac-del-btn')) {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const cpn = state.adminCoupons.find((item) => item.id === id);
      openConfirmModal({
        title: '确认删除优惠券',
        message: `确定永久删除优惠券「${cpn?.code || id}」（${cpn?.title || ''}）吗？`,
        onConfirm: async () => {
          await api(`/api/admin/coupons/${id}`, { method: 'DELETE' });
          showToast('优惠券已删除');
          await loadAdminCoupons();
          renderAdminCoupons();
        },
      });
    });
  }
}

// ============================================================================
// ADMIN ORDERS CONSOLE (Horizontal Scroll + Fixed-Right Action Column + Detail Drawer)
// ============================================================================
function openAdminOrderDrawer(o) {
  openDrawer({
    title: `订单详情：${o.id}`,
    testId: 'admin-order-detail-drawer',
    bodyHtml: `
      <div class="kv-list" style="margin-bottom:14px;">
        <div class="kv-key">订单号</div><div>${esc(o.id)}</div>
        <div class="kv-key">买家账号</div><div>${esc(o.username)}</div>
        <div class="kv-key">状态</div><div><span class="badge ${esc(o.status)}">${esc(o.status_label)}</span></div>
        <div class="kv-key">收货人</div><div>${esc(o.receiver_name)} (${esc(o.receiver_phone)})</div>
        <div class="kv-key">收货地址</div><div>${esc(o.receiver_address)}</div>
        <div class="kv-key">优惠券</div><div>${esc(o.coupon_code || '未使用')} (-¥${o.discount})</div>
        <div class="kv-key">实付金额</div><div class="price">¥${o.payable_amount}</div>
      </div>
      <h3>商品明细</h3>
      <table class="table">
        <thead><tr><th>商品</th><th>单价</th><th>数量</th><th>小计</th></tr></thead>
        <tbody>${o.items.map((it) => `<tr><td>${esc(it.name)}</td><td>¥${it.price}</td><td>${it.quantity}</td><td>¥${it.subtotal}</td></tr>`).join('')}</tbody>
      </table>
      <h3>状态流转时间轴</h3>
      <ul class="timeline">${o.timeline.map((t) => `<li>${esc(t.label)} (${esc(t.at)})</li>`).join('')}</ul>
    `,
    footerHtml: `<button type="button" class="btn btn-secondary" id="ao-close-btn">关闭</button>`,
    onMount: () => {
      document.getElementById('ao-close-btn').addEventListener('click', closeDrawer);
    },
  });
}

function renderAdminOrders() {
  const c = state.adminOrderCounts;
  const tabs = [
    ['', `全部 (${c.all || 0})`],
    ['pending', `待支付 (${c.pending || 0})`],
    ['paid', `已支付 (${c.paid || 0})`],
    ['shipped', `已发货 (${c.shipped || 0})`],
    ['completed', `已完成 (${c.completed || 0})`],
    ['cancelled', `已取消 (${c.cancelled || 0})`],
    ['refunded', `已退款 (${c.refunded || 0})`],
  ];
  const rows = state.adminOrders.length
    ? state.adminOrders.map((o) => `
      <tr data-testid="admin-order-row-${esc(o.id)}">
        <td><strong>${esc(o.id)}</strong></td>
        <td>${esc(o.username)}</td>
        <td>${esc(o.receiver_name)}</td>
        <td>${esc(o.receiver_phone)}</td>
        <td>${esc(o.receiver_address)}</td>
        <td>¥${o.items_amount}</td>
        <td>${esc(o.coupon_code || '-')} (-¥${o.discount})</td>
        <td class="price">¥${o.payable_amount}</td>
        <td><span class="badge ${esc(o.status)}">${esc(o.status_label)}</span></td>
        <td class="muted">${esc(o.created_at.slice(0, 19).replace('T', ' '))}</td>
        <td class="col-fixed-right">
          <div class="row-gap">
            <button type="button" class="btn btn-secondary btn-sm ao-view-btn" data-id="${esc(o.id)}" data-testid="ao-view-${esc(o.id)}">详情</button>
            ${actionButtons(o)}
          </div>
        </td>
      </tr>
    `).join('')
    : '<tr><td colspan="11" class="muted" style="text-align:center;padding:20px;">暂无符合条件的订单</td></tr>';

  appEl.innerHTML = `
    <section class="card" data-testid="admin-orders-page">
      <h1 style="margin-top:0;">订单运营管理</h1>
      <div class="tabs-bar" data-testid="ao-status-tabs">
        ${tabs.map(([val, label]) => `<button type="button" class="tab-btn ao-tab ${state.adminOrderQuery.status === val ? 'active' : ''}" data-status="${val}" data-testid="ao-tab-${val || 'all'}">${label}</button>`).join('')}
      </div>
      <form id="ao-filter-form" class="toolbar">
        <input class="input" id="ao-q" data-testid="ao-search-input" placeholder="搜索订单号 / 买家 / 收货人 / 券码" value="${esc(state.adminOrderQuery.q)}">
        <button type="submit" class="btn btn-secondary" data-testid="ao-filter-btn">查询</button>
      </form>
      <div class="table-scroll-wrap" data-testid="ao-table-wrap">
        <table class="table table-wide">
          <thead>
            <tr>
              <th>订单号</th><th>买家</th><th>收货人</th><th>手机号</th><th>收货地址</th><th>商品额</th><th>优惠券</th><th>实付</th><th>状态</th><th>下单时间</th>
              <th class="col-fixed-right">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;

  for (const tab of appEl.querySelectorAll('.ao-tab')) {
    tab.addEventListener('click', async () => {
      state.adminOrderQuery.status = tab.getAttribute('data-status');
      await loadAdminOrders();
      renderAdminOrders();
    });
  }
  document.getElementById('ao-filter-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    state.adminOrderQuery.q = document.getElementById('ao-q').value.trim();
    await loadAdminOrders();
    renderAdminOrders();
  });
  for (const btn of appEl.querySelectorAll('.ao-view-btn')) {
    btn.addEventListener('click', () => {
      const o = state.adminOrders.find((item) => item.id === btn.getAttribute('data-id'));
      if (o) openAdminOrderDrawer(o);
    });
  }
  bindOrderActions(appEl, async () => {
    await loadAdminOrders();
    renderAdminOrders();
  });
}

// ============================================================================
// ROUTER & BOOTSTRAP
// ============================================================================
async function renderRoute() {
  const route = getRoute();
  if (!state.user && route !== '/login') {
    navigate('/login');
    return;
  }
  if (state.user && (route === '/' || route === '/login')) {
    navigate('/products');
    return;
  }
  syncNav(route);

  if (route === '/login') {
    await refreshCaptcha();
    renderLogin();
    return;
  }
  if (route === '/products') {
    await loadProducts();
    renderProducts();
    return;
  }
  if (route.startsWith('/product/')) {
    const id = route.slice('/product/'.length);
    try {
      const res = await api(`/api/products/${encodeURIComponent(id)}`);
      state.productDetail = res.product;
    } catch {
      state.productDetail = null;
    }
    renderProductDetail();
    return;
  }
  if (route === '/cart') {
    await refreshCart();
    renderCart();
    return;
  }
  if (route === '/checkout') {
    await Promise.all([refreshCart(), loadAddresses()]);
    if ((state.cart.items || []).some((i) => i.selected)) {
      await loadCheckoutPreview(state.couponCode);
    }
    renderCheckout();
    return;
  }
  if (route === '/orders') {
    await loadOrders();
    renderOrders();
    return;
  }
  if (route.startsWith('/order/')) {
    const id = route.slice('/order/'.length);
    try {
      const res = await api(`/api/orders/${encodeURIComponent(id)}`);
      state.orderDetail = res.order;
    } catch {
      state.orderDetail = null;
    }
    renderOrderDetail();
    return;
  }
  if (route === '/addresses') {
    await loadAddresses();
    renderAddresses();
    return;
  }
  if (route === '/admin/products') {
    await loadAdminProducts();
    renderAdminProducts();
    return;
  }
  if (route === '/admin/coupons') {
    await loadAdminCoupons();
    renderAdminCoupons();
    return;
  }
  if (route === '/admin/orders') {
    await loadAdminOrders();
    renderAdminOrders();
    return;
  }
  navigate('/products');
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST', body: '{}' });
  state.user = null;
  state.cart = { items: [], selected_count: 0, total_quantity: 0, selected_amount: 0, total_amount: 0 };
  showToast('已退出登录');
  navigate('/login');
});

window.addEventListener('hashchange', () => {
  closeDrawer();
  closeModal();
  void renderRoute();
});

async function bootstrap() {
  try {
    state.user = await api('/api/me');
    await refreshCart();
  } catch {
    state.user = null;
  }
  await renderRoute();
}

void bootstrap();
