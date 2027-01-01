#!/usr/bin/env node
// Deterministic local fixture servers for ASI v2 Functional Benchmark (Tracks B, C, D).
// Track A uses the real locally deployed open-source likeshop Docker stack at http://127.0.0.1:19106/admin.
import { createServer } from 'node:http';
import net from 'node:net';

function html(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
}

// Track B: Paired normal vs wrong-business-state web app (commit 867a23f / Luna High style, pure functional).
export function createTrackBServer({ mutated = false } = {}) {
  let cartQty = 0;
  let couponTotal = 500;
  const couponUsed = 12;
  let draftPrice = 299;
  const draftCost = 200;

  return createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/api/reset') {
      cartQty = 0;
      couponTotal = 500;
      draftPrice = 299;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cart/add') {
      cartQty += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ qty: cartQty, total: mutated ? 299 : cartQty * 299 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/coupon/update') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
          return;
        }
        const next = Number(parsed?.total || 0);
        if (next < couponUsed && !mutated) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `发放总量不能小于已领取数量(${couponUsed})`, total: couponTotal }));
          return;
        }
        couponTotal = next;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, total: couponTotal }));
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/draft/save') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
          return;
        }
        const next = Number(parsed?.price || 0);
        if (next < draftCost && !mutated) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `售价不能低于成本价(${draftCost}元)`, price: draftPrice }));
          return;
        }
        draftPrice = next;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, price: draftPrice }));
      });
      return;
    }

    if (u.pathname === '/submit') {
      const statusText = mutated ? '未提交成功' : '提交成功';
      html(res, `<!doctype html><html><head><meta charset="utf-8"><title>工单提交</title></head><body>
        <h1>工单提交</h1>
        <input id="order-note" placeholder="输入备注" />
        <button id="submit-btn" type="button">提交</button>
        <div id="submit-status">待提交</div>
        <script>
          document.getElementById('submit-btn').addEventListener('click', () => {
            document.getElementById('submit-status').textContent = ${JSON.stringify(statusText)};
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/cart') {
      const shownTotal = mutated && cartQty >= 2 ? 299 : cartQty * 299;
      html(res, `<!doctype html><html><head><meta charset="utf-8"><title>购物车</title></head><body>
        <h1>购物车</h1>
        <div data-testid="unit-price">单价 299 元</div>
        <button id="add-kb" type="button">加入机械键盘</button>
        <button id="reset-cart" type="button">清空</button>
        <div>数量：<span id="cart-qty">${cartQty}</span></div>
        <div>合计：<span id="cart-total">${shownTotal} 元</span></div>
        <script>
          document.getElementById('add-kb').addEventListener('click', async () => {
            const r = await fetch('/api/cart/add', { method: 'POST' }).then(x => x.json());
            document.getElementById('cart-qty').textContent = String(r.qty);
            document.getElementById('cart-total').textContent = r.total + ' 元';
          });
          document.getElementById('reset-cart').addEventListener('click', async () => {
            await fetch('/api/reset', { method: 'POST' });
            document.getElementById('cart-qty').textContent = '0';
            document.getElementById('cart-total').textContent = '0 元';
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/coupon') {
      html(res, `<!doctype html><html><head><meta charset="utf-8"><title>优惠券配置</title></head><body>
        <h1>优惠券总量配置</h1>
        <div>已领取：<span id="coupon-used">${couponUsed}</span> 张</div>
        <div>当前总量：<span id="coupon-total">${couponTotal} 张</span></div>
        <input id="coupon-input" type="number" value="${couponTotal}" />
        <button id="coupon-save" type="button">保存总量</button>
        <div id="coupon-msg"></div>
        <script>
          document.getElementById('coupon-save').addEventListener('click', async () => {
            const val = Number(document.getElementById('coupon-input').value);
            const r = await fetch('/api/coupon/update', { method: 'POST', body: JSON.stringify({ total: val }) }).then(x => x.json());
            document.getElementById('coupon-total').textContent = r.total + ' 张';
            document.getElementById('coupon-msg').textContent = r.ok ? '已保存' : r.error;
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/draft') {
      html(res, `<!doctype html><html><head><meta charset="utf-8"><title>草稿定价</title></head><body>
        <h1>商品草稿定价</h1>
        <div>成本价：<span id="draft-cost">${draftCost} 元</span></div>
        <div>当前售价：<span id="draft-price">${draftPrice} 元</span></div>
        <input id="price-input" type="number" value="${draftPrice}" />
        <button id="price-save" type="button">保存草稿</button>
        <div id="price-msg"></div>
        <script>
          document.getElementById('price-save').addEventListener('click', async () => {
            const val = Number(document.getElementById('price-input').value);
            const r = await fetch('/api/draft/save', { method: 'POST', body: JSON.stringify({ price: val }) }).then(x => x.json());
            document.getElementById('draft-price').textContent = r.price + ' 元';
            document.getElementById('price-msg').textContent = r.ok ? '保存成功' : r.error;
          });
        </script>
      </body></html>`);
      return;
    }

    html(res, `<!doctype html><html><head><meta charset="utf-8"><title>业务核对靶场</title></head><body>
      <h1>业务核对靶场</h1>
      <ul>
        <li><a href="/submit">工单提交</a></li>
        <li><a href="/cart">购物车</a></li>
        <li><a href="/coupon">优惠券总量</a></li>
        <li><a href="/draft">商品草稿定价</a></li>
      </ul>
    </body></html>`);
  });
}

// Track C: Complex interaction fixture (dialog confirm/prompt, wait_hidden preserving input, ?query nav, nested iframe).
export function createTrackCServer() {
  return createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/workspace') {
      const id = String(u.searchParams.get('id') || '1');
      const sku = id === '2' ? 'SKU-2002' : 'SKU-1001';
      html(res, `<!doctype html><html><head><meta charset="utf-8"><title>复杂交互工作台</title></head><body>
        <h1>商品详情</h1>
        <div id="sku-code">${sku}</div>
        <a id="switch-item-2" href="/workspace?id=2">切换到商品2</a>
        <div class="section">
          <label for="secret-note">备注输入</label>
          <input id="secret-note" type="text" value="" />
          <button id="hide-note" type="button">折叠备注</button>
          <button id="read-note" type="button">校验备注保留值</button>
          <div id="note-result">idle</div>
        </div>
        <div class="section">
          <button id="confirm-archive" type="button">归档商品</button>
          <div id="confirm-status">未归档</div>
          <button id="prompt-tag" type="button">设置标签</button>
          <div id="prompt-status">无标签</div>
        </div>
        <iframe id="detail-frame" src="/frame-detail?id=${encodeURIComponent(id)}" width="420" height="120"></iframe>
        <script>
          const note = document.getElementById('secret-note');
          document.getElementById('hide-note').addEventListener('click', () => { note.style.display = 'none'; });
          document.getElementById('read-note').addEventListener('click', () => {
            document.getElementById('note-result').textContent = 'KEEP:' + note.value;
          });
          document.getElementById('confirm-archive').addEventListener('click', () => {
            document.getElementById('confirm-status').textContent = confirm('确认归档？') ? '已归档' : '已取消';
          });
          document.getElementById('prompt-tag').addEventListener('click', () => {
            const v = prompt('请输入标签');
            document.getElementById('prompt-status').textContent = v ? ('TAG:' + v) : '无标签';
          });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/frame-detail') {
      const id = String(u.searchParams.get('id') || '1');
      const stock = id === '2' ? '库存 42 件' : '库存 88 件';
      html(res, `<!doctype html><html><head><meta charset="utf-8"></head><body>
        <span id="frame-stock">${stock}</span>
      </body></html>`);
      return;
    }
    html(res, 'Not Found', 404);
  });
}

// Track D1: Deterministic hang/timeout blackhole server (never sends HTTP response).
export function createTimeoutServer() {
  const sockets = new Set();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  srv.destroyAll = () => {
    for (const s of sockets) s.destroy();
  };
  return srv;
}

// Track D2: Multi-field mismatch page (both #order-total and #order-status are wrong).
export function createTrackD2Server() {
  return createServer((req, res) => {
    html(res, `<!doctype html><html><head><meta charset="utf-8"><title>订单结算核对</title></head><body>
      <h1>订单结算核对</h1>
      <div>商品：机械键盘 × 2（单价 299.00 元，应合计 598.00 元，发货后状态应为“已发货”）</div>
      <div>实付总额：<span id="order-total">299.00 元</span></div>
      <div>订单状态：<span id="order-status">待付款</span></div>
    </body></html>`);
  });
}

export async function listenServer(srv, host = '127.0.0.1', port = 0) {
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, host, resolve);
  });
  const addr = srv.address();
  return `http://${host}:${addr.port}`;
}

export async function closeServer(srv) {
  if (!srv) return;
  if (typeof srv.destroyAll === 'function') srv.destroyAll();
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  await new Promise((resolve) => srv.close(() => resolve()));
}
