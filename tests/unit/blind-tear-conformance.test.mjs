// Blind Tear-layer & architectural conformance tests.
// Honest assertions: never weaken expectations to mask real defects or doc-code mismatches.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import * as mockOnly from '../../scripts/review_rules/mock-only.mjs';
import {
  BUG_DEFINITIONS,
  buildBugMap,
  CRUD_BUG_DEFINITIONS,
  createShopServer,
  USERS,
} from '../../skills/autoskill/examples/shop-demo/server.mjs';
import { REPO_ROOT } from '../support/tear-runner.mjs';

const TARGET_MODULE_DIRS = Object.freeze([
  'skills/autoskill/app/autoskill/core',
  'skills/autoskill/app/autoskill/coverage',
  'skills/autoskill/app/autoskill/recorder',
  'skills/autoskill/app/autoskill/replay',
  'skills/autoskill/app/autoskill/server',
  'plugin',
]);

async function withShopServer({ bugs = 'none', adminKey = 'mock-admin-key-blind-test' } = {}, fn) {
  const { server, state } = createShopServer({ port: 0, bugs, adminKey });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function request(path, { method = 'GET', headers = {}, body, token = null } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    let payload = body;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, buf, text, json };
  }

  async function loginAs(username) {
    const cap = await request('/api/captcha');
    assert.equal(cap.status, 200);
    const capId = cap.json?.captcha_id;
    assert.ok(capId, 'captcha_id must be returned');
    const code = state.captchas.get(capId)?.code;
    assert.ok(code, 'captcha code must be stored in server state');
    const res = await request('/api/login', {
      method: 'POST',
      body: {
        username,
        password: USERS[username].password,
        captcha_id: capId,
        captcha_code: code,
      },
    });
    assert.equal(res.status, 200, `login failed for ${username}: ${res.text}`);
    return { token: res.json.token, user: res.json.user };
  }

  try {
    return await fn({ baseUrl, state, request, loginAs });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
}

function collectJsFiles(dir, out = []) {
  const full = join(REPO_ROOT, dir);
  if (!existsSync(full)) return out;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const next = join(full, entry.name);
    if (entry.isDirectory()) collectJsFiles(relative(REPO_ROOT, next), out);
    else if (/\.(mjs|js|cjs)$/.test(entry.name)) out.push(resolve(next));
  }
  return out;
}

const STATIC_IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const ALL_IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function findCycles(graph, seeds) {
  const state = new Map();
  const stack = [];
  const cycles = [];
  const seen = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const st = state.get(next) || 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        const cycle = stack.slice(idx).concat(next).map((p) => relative(REPO_ROOT, p).replaceAll('\\', '/'));
        const key = cycle.slice(0, -1).sort().join('|');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (st === 0 && graph.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const seed of seeds) {
    if ((state.get(seed) || 0) === 0) dfs(seed);
  }
  return cycles;
}

describe('Shop Demo Tear/API contract conformance', () => {
  it('passes health check and captcha + login validation contracts (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ state, request, loginAs }) => {
      const health = await request('/api/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });

      const unauth = await request('/api/me');
      assert.equal(unauth.status, 401);

      const cap = await request('/api/captcha');
      assert.equal(cap.status, 200);
      assert.ok(cap.json.captcha_id);
      assert.equal(cap.json.image_url, `/api/captcha.png?id=${cap.json.captcha_id}`);

      const png = await request(cap.json.image_url);
      assert.equal(png.status, 200);
      assert.equal(png.headers.get('content-type'), 'image/png');
      assert.equal(png.buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      const emptyPw = await request('/api/login', {
        method: 'POST',
        body: {
          username: 'mock_buyer',
          password: '',
          captcha_id: cap.json.captcha_id,
          captcha_code: state.captchas.get(cap.json.captcha_id)?.code,
        },
      });
      assert.equal(emptyPw.status, 422);

      const badCap = await request('/api/login', {
        method: 'POST',
        body: {
          username: 'mock_buyer',
          password: USERS.mock_buyer.password,
          captcha_id: cap.json.captcha_id,
          captcha_code: 'ZZZZ',
        },
      });
      assert.equal(badCap.status, 422);

      const { token, user } = await loginAs('mock_buyer');
      assert.equal(user.role, 'buyer');
      const me = await request('/api/me', { token });
      assert.equal(me.status, 200);
      assert.equal(me.json.username, 'mock_buyer');
    });
  });

  it('completes buyer flow: products -> cart -> checkout preview -> order -> pay/cancel (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ request, loginAs }) => {
      const { token } = await loginAs('mock_buyer');

      const list = await request('/api/products?q=机械键盘&sort=price_asc', { token });
      assert.equal(list.status, 200);
      assert.equal(list.json.items.length, 1);
      const product = list.json.items[0];
      assert.equal(product.id, 'P-101');
      const initialStock = product.stock;

      const added = await request('/api/cart/items', {
        method: 'POST',
        token,
        body: { product_id: product.id, quantity: 2 },
      });
      assert.equal(added.status, 200);
      assert.equal(added.json.total_quantity, 2);
      assert.equal(added.json.total_amount, product.price * 2);

      const preview = await request('/api/checkout/preview', {
        method: 'POST',
        token,
        body: { coupon_code: 'SAVE20' },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.json.coupon_applied, true);
      assert.equal(preview.json.discount, 20);
      assert.equal(preview.json.payable_amount, product.price * 2 - 20);

      const created = await request('/api/orders', {
        method: 'POST',
        token,
        body: { address_id: 'ADDR-101', coupon_code: 'SAVE20' },
      });
      assert.equal(created.status, 201);
      const orderId = created.json.order.id;
      assert.equal(created.json.order.payable_amount, product.price * 2 - 20);

      const afterOrder = await request(`/api/products/${product.id}`, { token });
      assert.equal(afterOrder.json.product.stock, initialStock - 2);

      // Cancel pending order -> restocks
      const cancelled = await request(`/api/orders/${orderId}/cancel`, { method: 'POST', token });
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.json.order.status, 'cancelled');
      const afterCancel = await request(`/api/products/${product.id}`, { token });
      assert.equal(afterCancel.json.product.stock, initialStock);

      // New order -> pay -> ship -> cannot cancel when shipped
      await request('/api/cart/items', {
        method: 'POST',
        token,
        body: { product_id: product.id, quantity: 1 },
      });
      const o2 = await request('/api/orders', {
        method: 'POST',
        token,
        body: { address_id: 'ADDR-101' },
      });
      assert.equal(o2.status, 201);
      const o2Id = o2.json.order.id;
      assert.equal((await request(`/api/orders/${o2Id}/pay`, { method: 'POST', token })).status, 200);
      assert.equal((await request(`/api/orders/${o2Id}/ship`, { method: 'POST', token })).status, 200);
      assert.equal((await request(`/api/orders/${o2Id}/cancel`, { method: 'POST', token })).status, 409);
    });
  });

  it('supports address CRUD with default fallback (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ request, loginAs }) => {
      const { token } = await loginAs('mock_buyer');
      const created = await request('/api/addresses', {
        method: 'POST',
        token,
        body: {
          receiver_name: '测试收货人',
          receiver_phone: '13800138999',
          region: '上海市 静安区',
          detail_address: '南京西路 1000 号 2 室',
          tag: '家',
          is_default: true,
        },
      });
      assert.equal(created.status, 201);
      const id = created.json.address.id;
      assert.equal(created.json.address.is_default, true);

      const updated = await request(`/api/addresses/${id}`, {
        method: 'PUT',
        token,
        body: {
          receiver_name: '更新收货人',
          receiver_phone: '13800138999',
          region: '上海市 静安区',
          detail_address: '南京西路 1000 号 3 室',
          tag: '公司',
          is_default: true,
        },
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.json.address.receiver_name, '更新收货人');

      const deleted = await request(`/api/addresses/${id}`, { method: 'DELETE', token });
      assert.equal(deleted.status, 200);
      const list = await request('/api/addresses', { token });
      assert.equal(list.status, 200);
      assert.ok(list.json.items.some((a) => a.is_default), 'remaining address must fall back to default');
    });
  });

  it('supports admin product & coupon CRUD validation contracts (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ request, loginAs }) => {
      const { token } = await loginAs('mock_vip');

      const createdProd = await request('/api/admin/products', {
        method: 'POST',
        token,
        body: {
          name: '盲测测试商品',
          sku: 'SKU-BLIND01',
          category: '数码',
          price: 199,
          cost_price: 99,
          stock: 10,
          status: 'active',
          channel: 'all',
          compliance_checked: true,
        },
      });
      assert.equal(createdProd.status, 201);
      const prodId = createdProd.json.product.id;

      const badMargin = await request(`/api/admin/products/${prodId}`, {
        method: 'PUT',
        token,
        body: {
          name: '盲测测试商品',
          sku: 'SKU-BLIND01',
          category: '数码',
          price: 90,
          cost_price: 99,
          stock: 10,
          status: 'draft',
          channel: 'all',
          compliance_checked: true,
        },
      });
      assert.equal(badMargin.status, 422);
      assert.equal((await request(`/api/admin/products/${prodId}`, { method: 'DELETE', token })).status, 200);

      const createdCpn = await request('/api/admin/coupons', {
        method: 'POST',
        token,
        body: {
          code: 'BLIND10',
          title: '盲测满100减10',
          face_value: 10,
          min_threshold: 100,
          total_quota: 50,
          start_date: '2026-01-01',
          end_date: '2027-12-31',
          category_scope: 'all',
          channel: 'all',
          status: 'active',
        },
      });
      assert.equal(createdCpn.status, 201);
      const cpnId = createdCpn.json.coupon.id;

      const quotaBelowUsed = await request('/api/admin/coupons/CPN-101', {
        method: 'PUT',
        token,
        body: {
          code: 'SAVE20',
          title: '满100减20全场通用券',
          face_value: 20,
          min_threshold: 100,
          total_quota: 1,
          start_date: '2026-01-01',
          end_date: '2027-12-31',
          category_scope: 'all',
          channel: 'all',
          status: 'active',
        },
      });
      assert.equal(quotaBelowUsed.status, 422);
      assert.equal((await request(`/api/admin/coupons/${cpnId}`, { method: 'DELETE', token })).status, 200);
    });
  });

  it('denies mock_buyer (role: buyer) access to /api/admin/* endpoints with 403', async () => {
    await withShopServer({ bugs: 'none' }, async ({ request, loginAs }) => {
      const { token, user } = await loginAs('mock_buyer');
      assert.equal(user.role, 'buyer');

      const statuses = {
        products: (await request('/api/admin/products', { token })).status,
        coupons: (await request('/api/admin/coupons', { token })).status,
        orders: (await request('/api/admin/orders', { token })).status,
      };
      assert.deepEqual(
        statuses,
        { products: 403, coupons: 403, orders: 403 },
        `RBAC defect: mock_buyer (role=buyer) must receive 403 on /api/admin/*, got ${JSON.stringify(statuses)}`,
      );
    });
  });

  it('matches shop-demo README.md for default-enabled bug flags (--bugs default)', () => {
    const readme = readFileSync(join(REPO_ROOT, 'skills/autoskill/examples/shop-demo/README.md'), 'utf8');
    const defaultMap = buildBugMap('default');
    const enabledByDefault = Object.entries(defaultMap)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name);

    const undocumentedDefaults = enabledByDefault.filter((name) => !readme.includes(name));
    assert.deepEqual(
      undocumentedDefaults,
      [],
      `README.md doc-code mismatch: --bugs default enables undocumented flags: ${undocumentedDefaults.join(', ')} (all CRUD flags: ${CRUD_BUG_DEFINITIONS.join(', ')}; README lists only ${BUG_DEFINITIONS.length} BUG_DEFINITIONS)`,
    );
  });
});

describe('Module boundary & architectural wiring conformance', () => {
  it('has zero broken relative imports across core, coverage, recorder, replay, server, and plugin', () => {
    const files = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    assert.ok(files.length > 0);
    const broken = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(ALL_IMPORT_RE)) {
        const spec = m[1] || m[2];
        const target = resolve(dirname(file), spec);
        if (!existsSync(target) || statSync(target).isDirectory()) {
          broken.push({
            from: relative(REPO_ROOT, file).replaceAll('\\', '/'),
            spec,
          });
        }
      }
    }
    assert.deepEqual(broken, []);
  });

  it('has zero direct circular imports within core, coverage, recorder, replay, server, and plugin', () => {
    const files = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    const fileSet = new Set(files);
    const graph = new Map();
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      const edges = [];
      for (const m of src.matchAll(ALL_IMPORT_RE)) {
        const target = resolve(dirname(file), m[1] || m[2]);
        if (fileSet.has(target)) edges.push(target);
      }
      graph.set(file, [...new Set(edges)]);
    }
    assert.deepEqual(findCycles(graph, files), []);
  });

  it('has zero transitive static circular imports reachable from core, coverage, recorder, replay, server, and plugin', () => {
    const seeds = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    const seen = new Set(seeds);
    const queue = [...seeds];
    const staticGraph = new Map();
    while (queue.length) {
      const file = queue.shift();
      const src = readFileSync(file, 'utf8');
      const edges = [];
      for (const m of src.matchAll(STATIC_IMPORT_RE)) {
        const target = resolve(dirname(file), m[1]);
        if (existsSync(target) && !statSync(target).isDirectory()) {
          edges.push(target);
          if (!seen.has(target)) {
            seen.add(target);
            queue.push(target);
          }
        }
      }
      staticGraph.set(file, [...new Set(edges)]);
    }
    const cycles = findCycles(staticGraph, seeds);
    assert.deepEqual(
      cycles,
      [],
      `Found ${cycles.length} transitive static import cycle(s), e.g. ${cycles.slice(0, 5).map((c) => c.join(' -> ')).join('; ')}`,
    );
  });

  it('keeps tests/unit mock/loopback-only with zero external domains', () => {
    const findings = mockOnly.run(REPO_ROOT).filter((f) => f.path.startsWith('tests/unit/'));
    assert.deepEqual(findings, []);
  });

  it('enforces consistent formal recording stop gate between cli.mjs and qa-cli.mjs', () => {
    const cliSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/cli.mjs'), 'utf8');
    const qaCliSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/qa-cli.mjs'), 'utf8');

    const cliStopMatch = /if \(action === 'stop'\) \{([\s\S]*?)session\.stop\(/.exec(cliSrc);
    const qaFinishMatch = /export async function finish\(opts = \{\}\) \{([\s\S]*?)session\.stop\(/.exec(qaCliSrc);
    assert.ok(cliStopMatch, 'cli.mjs record stop block not found');
    assert.ok(qaFinishMatch, 'qa-cli.mjs finish block not found');

    const cliStopGuard = cliStopMatch[1];
    const qaFinishGuard = qaFinishMatch[1];

    assert.ok(cliStopGuard.includes('assertFormalRecordingStop('), 'cli.mjs must call assertFormalRecordingStop');
    assert.ok(qaFinishGuard.includes('assertFormalRecordingStop('), 'qa-cli.mjs must call assertFormalRecordingStop');

    // Gate consistency: neither entrypoint should silently skip assertFormalRecordingStop
    // based on whether cur.steps already contains an assertion or cur.explore is set.
    assert.equal(
      /steps\.some\(\s*\(\s*\w+\s*\)\s*=>\s*\w+\?\.assertion\s*\)/.test(cliStopGuard),
      /steps\.some\(\s*\(\s*\w+\s*\)\s*=>\s*\w+\?\.assertion\s*\)/.test(qaFinishGuard),
      'cli.mjs gates assertFormalRecordingStop behind steps.some(s => s?.assertion) while qa-cli.mjs invokes it unconditionally',
    );
    assert.equal(
      /!\w+\.explore/.test(cliStopGuard),
      /!\w+\.explore/.test(qaFinishGuard),
      'cli.mjs skips assertFormalRecordingStop when explore=true while qa-cli.mjs invokes it unconditionally',
    );
  });
});
