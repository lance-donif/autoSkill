const appEl = document.getElementById('app');
const topbarEl = document.getElementById('topbar');
const userEl = document.getElementById('current-user');
const navCartCountEl = document.getElementById('nav-cart-count');
const toastEl = document.getElementById('toast');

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
  orders: [],
  orderFilter: '',
  orderDetail: null,
  loginError: '',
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
  if (getRoute() === route) {
    void renderRoute();
  } else {
    window.location.hash = `#${route}`;
  }
}

function syncNav(route) {
  topbarEl.hidden = !state.user;
  if (state.user) {
    userEl.textContent = `${state.user.display_name} (${state.user.username})`;
    navCartCountEl.textContent = String(state.cart.total_quantity || 0);
  }
  for (const link of document.querySelectorAll('.nav-link')) {
    const href = (link.getAttribute('href') || '').replace(/^#/, '');
    const active = route === href || (href === '/products' && route.startsWith('/product/')) || (href === '/orders' && route.startsWith('/order/'));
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
  document.getElementById('captcha-img').addEventListener('click', () => {
    void refreshCaptcha();
  });
  document.getElementById('captcha-refresh').addEventListener('click', () => {
    void refreshCaptcha();
  });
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

function renderProducts() {
  const catOptions = ['<option value="">全部分类</option>']
    .concat(state.categories.map((c) => `<option value="${esc(c)}" ${state.productQuery.category === c ? 'selected' : ''}>${esc(c)}</option>`))
    .join('');

  const cards = state.products.length
    ? state.products.map((p) => `
      <article class="product-card" data-testid="product-card" data-product-id="${esc(p.id)}">
        <div>
          <span class="badge">${esc(p.category)}</span>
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
          <input class="input" id="search-input" data-testid="search-input" placeholder="搜索商品关键词" value="${esc(state.productQuery.q)}">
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
      <span class="badge">${esc(p.category)}</span>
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
        <table class="table">
          <thead><tr><th>选择</th><th>商品</th><th>单价</th><th>数量</th><th>小计</th><th>操作</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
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

  const pv = state.preview || {
    items_amount: state.cart.selected_amount,
    shipping_fee: state.cart.selected_amount >= 99 ? 0 : 10,
    discount: 0,
    payable_amount: state.cart.selected_amount + (state.cart.selected_amount >= 99 ? 0 : 10),
  };

  appEl.innerHTML = `
    <section class="card" data-testid="checkout-page">
      <h1>结算下单</h1>
      ${state.checkoutError ? `<div class="error-box" data-testid="checkout-error">${esc(state.checkoutError)}</div>` : ''}
      <h2>商品清单</h2>
      <table class="table">
        <thead><tr><th>商品</th><th>单价</th><th>数量</th><th>小计</th></tr></thead>
        <tbody>${selected.map((it) => `<tr><td>${esc(it.name)}</td><td>¥${it.price}</td><td>${it.quantity}</td><td>¥${it.subtotal}</td></tr>`).join('')}</tbody>
      </table>
      <div class="toolbar" style="margin-top:14px;">
        <input class="input" id="coupon-input" data-testid="coupon-input" placeholder="输入优惠券码（如 SAVE20）" value="${esc(state.couponCode)}">
        <button type="button" class="btn btn-secondary" id="apply-coupon-btn" data-testid="apply-coupon-btn">应用优惠券</button>
      </div>
      <div class="card" style="background:#f8fafc;">
        <div>商品小计：<strong data-testid="preview-items-amount">¥${pv.items_amount}</strong></div>
        <div>运费：<strong data-testid="preview-shipping">¥${pv.shipping_fee}</strong></div>
        <div>优惠减免：<strong data-testid="preview-discount">-¥${pv.discount}</strong></div>
        <div>预计应付：<strong class="price" data-testid="preview-payable">¥${pv.payable_amount}</strong></div>
      </div>
      <form id="checkout-form" novalidate>
        <div class="field"><label for="receiver-name">收货人姓名</label><input class="input" id="receiver-name" data-testid="receiver-name" name="receiver_name" placeholder="请输入收货人姓名"></div>
        <div class="field"><label for="receiver-phone">手机号</label><input class="input" id="receiver-phone" data-testid="receiver-phone" name="receiver_phone" placeholder="请输入 11 位手机号"></div>
        <div class="field"><label for="receiver-address">收货地址</label><input class="input" id="receiver-address" data-testid="receiver-address" name="receiver_address" placeholder="请输入详细收货地址（不少于 5 个字符）"></div>
        <button type="submit" class="btn" id="submit-order-btn" data-testid="submit-order-btn">提交订单</button>
      </form>
    </section>
  `;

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

function bindOrderActions(onDone) {
  for (const btn of appEl.querySelectorAll('.order-act-btn')) {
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
        <p class="muted">商品小计 ¥${o.items_amount} + 运费 ¥${o.shipping_fee} - 优惠 ¥${o.discount}</p>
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
  bindOrderActions(async () => {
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
      <table class="table">
        <thead><tr><th>商品</th><th>单价</th><th>数量</th><th>小计</th></tr></thead>
        <tbody>${o.items.map((it) => `<tr><td>${esc(it.name)}</td><td>¥${it.price}</td><td>${it.quantity}</td><td>¥${it.subtotal}</td></tr>`).join('')}</tbody>
      </table>
      <div class="row-gap" style="margin-top:14px;">${actionButtons(o)}</div>
      <h3>状态时间轴</h3>
      <ul class="timeline" data-testid="order-timeline">
        ${o.timeline.map((t) => `<li>${esc(t.label)} (${esc(t.at)})</li>`).join('')}
      </ul>
    </section>
  `;
  bindOrderActions(async () => {
    const res = await api(`/api/orders/${o.id}`);
    state.orderDetail = res.order;
    renderOrderDetail();
  });
}

async function renderRoute() {
  const route = getRoute();
  if (!state.user) {
    syncNav('/login');
    await refreshCaptcha();
    renderLogin();
    return;
  }
  syncNav(route);
  if (route === '/' || route === '/login' || route === '/products') {
    await loadProducts();
    renderProducts();
  } else if (route.startsWith('/product/')) {
    const id = route.slice('/product/'.length);
    try {
      const res = await api(`/api/products/${encodeURIComponent(id)}`);
      state.productDetail = res.product;
    } catch {
      state.productDetail = null;
    }
    renderProductDetail();
  } else if (route === '/cart') {
    await refreshCart();
    renderCart();
  } else if (route === '/checkout') {
    await refreshCart();
    if ((state.cart.items || []).some((i) => i.selected)) {
      await loadCheckoutPreview(state.couponCode);
    }
    renderCheckout();
  } else if (route === '/orders') {
    await loadOrders();
    renderOrders();
  } else if (route.startsWith('/order/')) {
    const id = route.slice('/order/'.length);
    try {
      const res = await api(`/api/orders/${encodeURIComponent(id)}`);
      state.orderDetail = res.order;
    } catch {
      state.orderDetail = null;
    }
    renderOrderDetail();
  } else {
    await loadProducts();
    renderProducts();
  }
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST', body: '{}' });
  state.user = null;
  state.loginError = '';
  navigate('/login');
});

window.addEventListener('hashchange', () => {
  void renderRoute();
});

(async () => {
  try {
    state.user = await api('/api/me');
    await refreshCart();
  } catch {
    state.user = null;
  }
  await renderRoute();
})();
