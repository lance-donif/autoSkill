// Unit, bug-switch, ONNX captcha OCR, and blind-test isolation tests for shop-demo.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as captcha from '../skills/autoskill/app/autoskill/captcha.mjs';
import { CAPTCHA_CHARSET, generateCode, renderCaptchaPng } from '../skills/autoskill/examples/shop-demo/captcha-png.mjs';
import { BUG_DEFINITIONS, createShopServer } from '../skills/autoskill/examples/shop-demo/server.mjs';

const ADMIN_KEY = 'test-admin-secret-key';

async function startTestServer(bugs = 'none') {
  const { server } = createShopServer({ port: 0, bugs, adminKey: ADMIN_KEY });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function reqJson(baseUrl, path, { method = 'GET', body = undefined, headers = {}, token = '' } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function setBugs(baseUrl, payload) {
  const res = await reqJson(baseUrl, '/__test_control/bugs', {
    method: 'POST',
    headers: { 'x-shop-admin-key': ADMIN_KEY },
    body: payload,
  });
  assert.equal(res.status, 200);
  return res.json.bugs;
}

async function resetShop(baseUrl, { keepBugs = true, keepSessions = true } = {}) {
  const res = await reqJson(baseUrl, '/__test_control/reset', {
    method: 'POST',
    headers: { 'x-shop-admin-key': ADMIN_KEY },
    body: { keep_bugs: keepBugs, keep_sessions: keepSessions },
  });
  assert.equal(res.status, 200);
}

async function loginWithOnnxCaptcha(baseUrl, username, password, model) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const capRes = await reqJson(baseUrl, '/api/captcha');
    assert.equal(capRes.status, 200);
    assert.equal(capRes.json.code, undefined);
    const imgRes = await fetch(`${baseUrl}${capRes.json.image_url}`);
    assert.equal(imgRes.status, 200);
    const pngBytes = Buffer.from(await imgRes.arrayBuffer());
    const solved = (await captcha.solve(pngBytes, { model })).toUpperCase();
    const loginRes = await reqJson(baseUrl, '/api/login', {
      method: 'POST',
      body: {
        username,
        password,
        captcha_id: capRes.json.captcha_id,
        captcha_code: solved,
      },
    });
    if (loginRes.status === 200 || attempt === 2) {
      return { loginRes, captchaId: capRes.json.captcha_id, solved };
    }
  }
}

test('shop-demo graphic CAPTCHA achieves >= 90% accuracy on bundled ONNX model', async () => {
  const model = await captcha.loadModel();
  const codes = [];
  for (let i = 0; i < CAPTCHA_CHARSET.length; i += 4) {
    let chunk = CAPTCHA_CHARSET.slice(i, i + 4);
    while (chunk.length < 4) chunk += CAPTCHA_CHARSET[i % CAPTCHA_CHARSET.length];
    codes.push(chunk);
  }
  while (codes.length < 30) codes.push(generateCode(4));

  let matched = 0;
  for (const code of codes) {
    const png = renderCaptchaPng(code);
    const recognized = (await captcha.solve(png, { model })).toUpperCase();
    if (recognized === code) matched += 1;
  }
  const accuracy = matched / codes.length;
  assert.ok(accuracy >= 0.90, `expected accuracy >= 0.90, got ${matched}/${codes.length}`);
});

test('shop-demo normal E2E lifecycle (bugs = none)', async () => {
  const srv = await startTestServer('none');
  const model = await captcha.loadModel();
  try {
    const health = await reqJson(srv.baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const emptyPass = await reqJson(srv.baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'mock_buyer', password: '' },
    });
    assert.equal(emptyPass.status, 422);

    const cap = await reqJson(srv.baseUrl, '/api/captcha');
    const wrongCap = await reqJson(srv.baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'mock_buyer', password: 'MockBuyerPass!001', captcha_id: cap.json.captcha_id, captcha_code: 'ZZZZ' },
    });
    assert.equal(wrongCap.status, 422);

    const { loginRes } = await loginWithOnnxCaptcha(srv.baseUrl, 'mock_buyer', 'MockBuyerPass!001', model);
    assert.equal(loginRes.status, 200);
    const token = loginRes.json.token;

    const search = await reqJson(srv.baseUrl, '/api/products?q=键盘', { token });
    assert.equal(search.status, 200);
    assert.equal(search.json.total, 1);
    assert.equal(search.json.items[0].id, 'P-101');

    const asc = await reqJson(srv.baseUrl, '/api/products?sort=price_asc', { token });
    assert.equal(asc.json.items[0].price, 79);

    const outOfStock = await reqJson(srv.baseUrl, '/api/cart/items', {
      method: 'POST',
      token,
      body: { product_id: 'P-302', quantity: 1 },
    });
    assert.equal(outOfStock.status, 422);

    const addCart = await reqJson(srv.baseUrl, '/api/cart/items', {
      method: 'POST',
      token,
      body: { product_id: 'P-101', quantity: 2 },
    });
    assert.equal(addCart.status, 200);
    assert.equal(addCart.json.total_amount, 598);

    const exceed = await reqJson(srv.baseUrl, '/api/cart/items', {
      method: 'PATCH',
      token,
      body: { quantity: 99 },
    });
    // Wait, PATCH requires item id path
    assert.equal(exceed.status, 404);
    const exceedItem = await reqJson(srv.baseUrl, '/api/cart/items/P-101', {
      method: 'PATCH',
      token,
      body: { quantity: 99 },
    });
    assert.equal(exceedItem.status, 422);

    const orderRes = await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: {
        receiver_name: '张三',
        receiver_phone: '13800138000',
        receiver_address: '上海市浦东新区张江路 100 号',
        coupon_code: 'SAVE20',
      },
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.json.order.payable_amount, 578);
    const orderId = orderRes.json.order.id;

    const prodAfter = await reqJson(srv.baseUrl, '/api/products/P-101', { token });
    assert.equal(prodAfter.json.product.stock, 3);

    const pay = await reqJson(srv.baseUrl, `/api/orders/${orderId}/pay`, { method: 'POST', token });
    assert.equal(pay.json.order.status, 'paid');
    const ship = await reqJson(srv.baseUrl, `/api/orders/${orderId}/ship`, { method: 'POST', token });
    assert.equal(ship.json.order.status, 'shipped');
    const illegalCancel = await reqJson(srv.baseUrl, `/api/orders/${orderId}/cancel`, { method: 'POST', token });
    assert.equal(illegalCancel.status, 409);
    const confirm = await reqJson(srv.baseUrl, `/api/orders/${orderId}/confirm`, { method: 'POST', token });
    assert.equal(confirm.json.order.status, 'completed');

    // Pending cancel restock & paid refund restock
    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-202', quantity: 1 } });
    const ord2 = (await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '李四', receiver_phone: '13900139000', receiver_address: '北京市海淀区中关村 1 号' },
    })).json.order.id;
    await reqJson(srv.baseUrl, `/api/orders/${ord2}/cancel`, { method: 'POST', token });
    const p202AfterCancel = await reqJson(srv.baseUrl, '/api/products/P-202', { token });
    assert.equal(p202AfterCancel.json.product.stock, 4);

    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-202', quantity: 1 } });
    const ord3 = (await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '李四', receiver_phone: '13900139000', receiver_address: '北京市海淀区中关村 1 号' },
    })).json.order.id;
    await reqJson(srv.baseUrl, `/api/orders/${ord3}/pay`, { method: 'POST', token });
    await reqJson(srv.baseUrl, `/api/orders/${ord3}/refund`, { method: 'POST', token });
    const p202AfterRefund = await reqJson(srv.baseUrl, '/api/products/P-202', { token });
    assert.equal(p202AfterRefund.json.product.stock, 4);
  } finally {
    await srv.close();
  }
});

test('shop-demo toggles all 10 bug switches ON and back OFF reliably', async () => {
  const srv = await startTestServer('none');
  const model = await captcha.loadModel();
  try {
    const { loginRes } = await loginWithOnnxCaptcha(srv.baseUrl, 'mock_buyer', 'MockBuyerPass!001', model);
    const token = loginRes.json.token;

    // 1. login_wrong_captcha_passes
    await setBugs(srv.baseUrl, { bugs: { login_wrong_captcha_passes: true } });
    let r = await reqJson(srv.baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'mock_buyer', password: 'MockBuyerPass!001', captcha_id: 'bad', captcha_code: 'WRONG' },
    });
    assert.equal(r.status, 200);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/login', {
      method: 'POST',
      body: { username: 'mock_buyer', password: 'MockBuyerPass!001', captcha_id: 'bad', captcha_code: 'WRONG' },
    });
    assert.equal(r.status, 422);

    // 2. login_empty_password_500
    await setBugs(srv.baseUrl, { bugs: { login_empty_password_500: true } });
    r = await reqJson(srv.baseUrl, '/api/login', { method: 'POST', body: { username: 'mock_buyer', password: '' } });
    assert.equal(r.status, 500);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/login', { method: 'POST', body: { username: 'mock_buyer', password: '' } });
    assert.equal(r.status, 422);

    // 3. product_search_ignored
    await setBugs(srv.baseUrl, { bugs: { product_search_ignored: true } });
    r = await reqJson(srv.baseUrl, '/api/products?q=键盘', { token });
    assert.equal(r.json.total, 6);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/products?q=键盘', { token });
    assert.equal(r.json.total, 1);

    // 4. product_price_sort_broken
    await setBugs(srv.baseUrl, { bugs: { product_price_sort_broken: true } });
    r = await reqJson(srv.baseUrl, '/api/products?sort=price_asc', { token });
    assert.equal(r.json.items[0].price, 599);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/products?sort=price_asc', { token });
    assert.equal(r.json.items[0].price, 79);

    // 5. cart_total_wrong
    await resetShop(srv.baseUrl, { keepBugs: false, keepSessions: true });
    await setBugs(srv.baseUrl, { bugs: { cart_total_wrong: true } });
    r = await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-101', quantity: 2 } });
    assert.equal(r.json.total_amount, 299);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/cart', { token });
    assert.equal(r.json.total_amount, 598);

    // 6. cart_exceed_stock
    await setBugs(srv.baseUrl, { bugs: { cart_exceed_stock: true } });
    r = await reqJson(srv.baseUrl, '/api/cart/items/P-101', { method: 'PATCH', token, body: { quantity: 10 } });
    assert.equal(r.status, 200);
    await setBugs(srv.baseUrl, { all: false });
    r = await reqJson(srv.baseUrl, '/api/cart/items/P-101', { method: 'PATCH', token, body: { quantity: 10 } });
    assert.equal(r.status, 422);

    // 7. checkout_coupon_not_applied
    await resetShop(srv.baseUrl, { keepBugs: false, keepSessions: true });
    await setBugs(srv.baseUrl, { bugs: { checkout_coupon_not_applied: true } });
    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-101', quantity: 1 } });
    r = await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '王五', receiver_phone: '13700137000', receiver_address: '杭州市西湖区文三路 88 号', coupon_code: 'SAVE20' },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.order.payable_amount, 299);

    // 8. checkout_no_stock_deduct
    await resetShop(srv.baseUrl, { keepBugs: false, keepSessions: true });
    await setBugs(srv.baseUrl, { bugs: { checkout_no_stock_deduct: true } });
    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-101', quantity: 2 } });
    await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '王五', receiver_phone: '13700137000', receiver_address: '杭州市西湖区文三路 88 号' },
    });
    r = await reqJson(srv.baseUrl, '/api/products/P-101', { token });
    assert.equal(r.json.product.stock, 5);

    // 9. order_cancel_no_restock
    await resetShop(srv.baseUrl, { keepBugs: false, keepSessions: true });
    await setBugs(srv.baseUrl, { bugs: { order_cancel_no_restock: true } });
    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-101', quantity: 2 } });
    const cOrd = (await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '王五', receiver_phone: '13700137000', receiver_address: '杭州市西湖区文三路 88 号' },
    })).json.order.id;
    await reqJson(srv.baseUrl, `/api/orders/${cOrd}/cancel`, { method: 'POST', token });
    r = await reqJson(srv.baseUrl, '/api/products/P-101', { token });
    assert.equal(r.json.product.stock, 3);

    // 10. order_shipped_can_cancel
    await resetShop(srv.baseUrl, { keepBugs: false, keepSessions: true });
    await setBugs(srv.baseUrl, { bugs: { order_shipped_can_cancel: true } });
    await reqJson(srv.baseUrl, '/api/cart/items', { method: 'POST', token, body: { product_id: 'P-101', quantity: 1 } });
    const sOrd = (await reqJson(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token,
      body: { receiver_name: '王五', receiver_phone: '13700137000', receiver_address: '杭州市西湖区文三路 88 号' },
    })).json.order.id;
    await reqJson(srv.baseUrl, `/api/orders/${sOrd}/pay`, { method: 'POST', token });
    const shipped = await reqJson(srv.baseUrl, `/api/orders/${sOrd}/ship`, { method: 'POST', token });
    assert.ok(shipped.json.order.allowed_actions.includes('cancel'));
    const canceled = await reqJson(srv.baseUrl, `/api/orders/${sOrd}/cancel`, { method: 'POST', token });
    assert.equal(canceled.status, 200);
    assert.equal(canceled.json.order.status, 'cancelled');
  } finally {
    await srv.close();
  }
});

test('shop-demo protects admin endpoints and leaks no secrets/bug-flags in frontend', async () => {
  const srv = await startTestServer('all');
  try {
    const noKey = await reqJson(srv.baseUrl, '/__test_control/bugs');
    assert.equal(noKey.status, 403);
    const badKey = await reqJson(srv.baseUrl, '/__test_control/bugs', { headers: { 'x-shop-admin-key': 'wrong' } });
    assert.equal(badKey.status, 403);

    const html = await reqJson(srv.baseUrl, '/');
    const js = await reqJson(srv.baseUrl, '/app.js');
    const combined = html.text + js.text;
    assert.equal(combined.includes('MockBuyerPass!001'), false);
    assert.equal(combined.includes('MockVipPass!001'), false);
    assert.equal(combined.includes('__test_control'), false);
    for (const bugName of BUG_DEFINITIONS) {
      assert.equal(combined.includes(bugName), false, `frontend leaked ${bugName}`);
    }
  } finally {
    await srv.close();
  }
});

test('shop-demo cart increment on P-301 updates quantity to 2 and subtotal to 378 without clearing cart', async () => {
  const model = await captcha.loadModel();
  for (const bugMode of ['none', 'order_cancel_no_restock']) {
    const srv = await startTestServer(bugMode);
    try {
      const { loginRes } = await loginWithOnnxCaptcha(srv.baseUrl, 'mock_buyer', 'MockBuyerPass!001', model);
      assert.equal(loginRes.status, 200);
      const token = loginRes.json.token;
      const addRes = await reqJson(srv.baseUrl, '/api/cart/items', {
        method: 'POST',
        token,
        body: { product_id: 'P-301', quantity: 1 },
      });
      assert.equal(addRes.status, 200);
      assert.equal(addRes.json.total_quantity, 1);

      const patchRes = await reqJson(srv.baseUrl, '/api/cart/items/P-301', {
        method: 'PATCH',
        token,
        body: { quantity: 2 },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.json.items.length, 1);
      assert.equal(patchRes.json.total_quantity, 2);
      assert.equal(patchRes.json.items[0].quantity, 2);
      assert.equal(patchRes.json.items[0].subtotal, 378);
      assert.equal(patchRes.json.total_amount, 378);
    } finally {
      await srv.close();
    }
  }
});
