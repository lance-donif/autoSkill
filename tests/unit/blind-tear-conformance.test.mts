// Blind Tear-layer & architectural conformance tests.
// Honest assertions: never weaken expectations to mask real defects or doc-code mismatches.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import * as mockOnly from '../../scripts/review_rules/mock-only.mts';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { REPO_ROOT } from '../support/tear-runner.mts';

interface ShopState {
  captchas: Map<string, { code: string }>;
  [key: string]: unknown;
}
interface ShopServerHandle {
  server: Server;
  state: ShopState;
}
interface ShopRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  token?: string | null;
}
interface ShopResponse {
  status: number;
  headers: Headers;
  buf: Buffer;
  text: string;
  json: Record<string, unknown> | null;
}
interface ShopSession {
  baseUrl: string;
  state: ShopState;
  request: (path: string, opts?: ShopRequestOptions) => Promise<ShopResponse>;
  loginAs: (username: string) => Promise<{ token: string; user: Record<string, unknown> }>;
}

const shopModPath: string = '../../skills/autoskill/examples/shop-demo/server.mjs';
const shopMod = await import(shopModPath) as {
  BUG_DEFINITIONS: ReadonlyArray<{ id: string }>;
  buildBugMap: (spec: string) => Map<string, unknown>;
  CRUD_BUG_DEFINITIONS: ReadonlyArray<{ id: string }>;
  createShopServer: (opts: { port: number; bugs: string; adminKey: string }) => ShopServerHandle;
  USERS: Record<string, { password: string; role?: string }>;
};
const { BUG_DEFINITIONS, buildBugMap, CRUD_BUG_DEFINITIONS, createShopServer, USERS } = shopMod;

const TARGET_MODULE_DIRS = Object.freeze([
  'skills/autoskill/app/autoskill/core',
  'skills/autoskill/app/autoskill/coverage',
  'skills/autoskill/app/autoskill/recorder',
  'skills/autoskill/app/autoskill/replay',
  'skills/autoskill/app/autoskill/server',
  'plugin',
]);

async function withShopServer<T>(
  { bugs = 'none', adminKey = 'mock-admin-key-blind-test' } = {},
  fn: (session: ShopSession) => T | Promise<T>,
): Promise<T> {
  const { server, state } = createShopServer({ port: 0, bugs, adminKey });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function request(path: string, { method = 'GET', headers = {}, body, token = null }: ShopRequestOptions = {}): Promise<ShopResponse> {
    const reqHeaders: Record<string, string> = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    let payload: string | Uint8Array | undefined;
    if (typeof body === 'string' || body instanceof Uint8Array) {
      payload = body;
    } else if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const fetchBody = typeof payload === 'string' ? payload : payload ? Buffer.from(payload) : undefined;
    const res = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: fetchBody });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, buf, text, json };
  }

  async function loginAs(username: string): Promise<{ token: string; user: Record<string, unknown> }> {
    const cap = await request('/api/captcha');
    assert.equal(cap.status, 200);
    const capId = cap.json?.captcha_id as string | undefined;
    assert.ok(capId, 'captcha_id must be returned');
    const code = state.captchas.get(capId)?.code;
    assert.ok(code, 'captcha code must be stored in server state');
    const userDef = USERS[username];
    assert.ok(userDef, `Unknown test user: ${username}`);
    const res = await request('/api/login', {
      method: 'POST',
      body: {
        username,
        password: userDef.password,
        captcha_id: capId,
        captcha_code: code,
      },
    });
    assert.equal(res.status, 200, `login failed for ${username}: ${res.text}`);
    return {
      token: String(res.json?.token ?? ''),
      user: (res.json?.user ?? {}) as Record<string, unknown>,
    };
  }

  try {
    return await fn({ baseUrl, state, request, loginAs });
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

function collectJsFiles(dir: string, out: string[] = []): string[] {
  const full = join(REPO_ROOT, dir);
  if (!existsSync(full)) return out;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const next = join(full, entry.name);
    if (entry.isDirectory()) collectJsFiles(relative(REPO_ROOT, next), out);
    else if (/\.(mts|mjs|ts|js|cjs)$/.test(entry.name)) out.push(resolve(next));
  }
  return out;
}

const STATIC_IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const ALL_IMPORT_RE = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function findCycles(graph: Map<string, string[]>, seeds: string[]): string[][] {
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seen = new Set<string>();

  function dfs(node: string): void {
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

void describe('Shop Demo Tear/API contract conformance', () => {
  void it('passes health check and captcha + login validation contracts (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ state, request, loginAs }) => {
      const health = await request('/api/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });

      const unauth = await request('/api/me');
      assert.equal(unauth.status, 401);

      const cap = await request('/api/captcha');
      assert.equal(cap.status, 200);
      assert.ok(cap.json);
      const captchaId = String(cap.json.captcha_id ?? '');
      const imageUrl = String(cap.json.image_url ?? '');
      assert.ok(captchaId);
      assert.equal(imageUrl, `/api/captcha.png?id=${captchaId}`);

      const png = await request(imageUrl);
      assert.equal(png.status, 200);
      assert.equal(png.headers.get('content-type'), 'image/png');
      assert.equal(png.buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      const emptyPw = await request('/api/login', {
        method: 'POST',
        body: {
          username: 'mock_buyer',
          password: '',
          captcha_id: captchaId,
          captcha_code: state.captchas.get(captchaId)?.code,
        },
      });
      assert.equal(emptyPw.status, 422);

      const buyer = USERS.mock_buyer;
      assert.ok(buyer);
      const badCap = await request('/api/login', {
        method: 'POST',
        body: {
          username: 'mock_buyer',
          password: buyer.password,
          captcha_id: captchaId,
          captcha_code: 'ZZZZ',
        },
      });
      assert.equal(badCap.status, 422);

      const { token, user } = await loginAs('mock_buyer');
      assert.equal(user.role, 'buyer');
      const me = await request('/api/me', { token });
      assert.equal(me.status, 200);
      assert.ok(me.json);
      assert.equal(me.json.username, 'mock_buyer');
    });
  });

  void it('completes buyer flow: products -> cart -> checkout preview -> order -> pay/cancel (bugs=none)', async () => {
    await withShopServer({ bugs: 'none' }, async ({ request, loginAs }) => {
      const { token } = await loginAs('mock_buyer');

      const list = await request('/api/products?q=机械键盘&sort=price_asc', { token });
      assert.equal(list.status, 200);
      assert.ok(list.json);
      const listItems = list.json.items as Array<{ id: string; stock: number; price: number }>;
      assert.equal(listItems.length, 1);
      const product = listItems[0];
      assert.ok(product);
      assert.equal(product.id, 'P-101');
      const initialStock = product.stock;

      const added = await request('/api/cart/items', {
        method: 'POST',
        token,
        body: { product_id: product.id, quantity: 2 },
      });
      assert.equal(added.status, 200);
      assert.ok(added.json);
      assert.equal(added.json.total_quantity, 2);
      assert.equal(added.json.total_amount, product.price * 2);

      const preview = await request('/api/checkout/preview', {
        method: 'POST',
        token,
        body: { coupon_code: 'SAVE20' },
      });
      assert.equal(preview.status, 200);
      assert.ok(preview.json);
      assert.equal(preview.json.coupon_applied, true);
      assert.equal(preview.json.discount, 20);
      assert.equal(preview.json.payable_amount, product.price * 2 - 20);

      const created = await request('/api/orders', {
        method: 'POST',
        token,
        body: { address_id: 'ADDR-101', coupon_code: 'SAVE20' },
      });
      assert.equal(created.status, 201);
      assert.ok(created.json);
      const createdOrder = created.json.order as { id: string; payable_amount: number };
      const orderId = createdOrder.id;
      assert.equal(createdOrder.payable_amount, product.price * 2 - 20);

      const afterOrder = await request(`/api/products/${product.id}`, { token });
      assert.ok(afterOrder.json);
      assert.equal((afterOrder.json.product as { stock: number }).stock, initialStock - 2);

      // Cancel pending order -> restocks
      const cancelled = await request(`/api/orders/${orderId}/cancel`, { method: 'POST', token });
      assert.equal(cancelled.status, 200);
      assert.ok(cancelled.json);
      assert.equal((cancelled.json.order as { status: string }).status, 'cancelled');
      const afterCancel = await request(`/api/products/${product.id}`, { token });
      assert.ok(afterCancel.json);
      assert.equal((afterCancel.json.product as { stock: number }).stock, initialStock);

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
      assert.ok(o2.json);
      const o2Id = (o2.json.order as { id: string }).id;
      assert.equal((await request(`/api/orders/${o2Id}/pay`, { method: 'POST', token })).status, 200);
      assert.equal((await request(`/api/orders/${o2Id}/ship`, { method: 'POST', token })).status, 200);
      assert.equal((await request(`/api/orders/${o2Id}/cancel`, { method: 'POST', token })).status, 409);
    });
  });

  void it('supports address CRUD with default fallback (bugs=none)', async () => {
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
      assert.ok(created.json);
      const createdAddr = created.json.address as { id: string; is_default: boolean };
      const id = createdAddr.id;
      assert.equal(createdAddr.is_default, true);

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
      assert.ok(updated.json);
      assert.equal((updated.json.address as { receiver_name: string }).receiver_name, '更新收货人');

      const deleted = await request(`/api/addresses/${id}`, { method: 'DELETE', token });
      assert.equal(deleted.status, 200);
      const list = await request('/api/addresses', { token });
      assert.equal(list.status, 200);
      assert.ok(list.json);
      const addrs = list.json.items as Array<{ is_default?: boolean }>;
      assert.ok(addrs.some((a) => a.is_default), 'remaining address must fall back to default');
    });
  });

  void it('supports admin product & coupon CRUD validation contracts (bugs=none)', async () => {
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
      assert.ok(createdProd.json);
      const prodId = (createdProd.json.product as { id: string }).id;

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
      assert.ok(createdCpn.json);
      const cpnId = (createdCpn.json.coupon as { id: string }).id;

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

  void it('denies mock_buyer (role: buyer) access to /api/admin/* endpoints with 403', async () => {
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

  void it('matches shop-demo README.md for default-enabled bug flags (--bugs default)', () => {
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

void describe('Module boundary & architectural wiring conformance', () => {
  void it('has zero broken relative imports across core, coverage, recorder, replay, server, and plugin', () => {
    const files = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    assert.ok(files.length > 0);
    const broken: Array<{ from: string; spec: string }> = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(ALL_IMPORT_RE)) {
        const spec = m[1] || m[2] || '';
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

  void it('has zero direct circular imports within core, coverage, recorder, replay, server, and plugin', () => {
    const files = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    const fileSet = new Set(files);
    const graph = new Map<string, string[]>();
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      const edges: string[] = [];
      for (const m of src.matchAll(ALL_IMPORT_RE)) {
        const target = resolve(dirname(file), m[1] || m[2] || '');
        if (fileSet.has(target)) edges.push(target);
      }
      graph.set(file, [...new Set(edges)]);
    }
    assert.deepEqual(findCycles(graph, files), []);
  });

  void it('has zero transitive static circular imports reachable from core, coverage, recorder, replay, server, and plugin', () => {
    const seeds = TARGET_MODULE_DIRS.flatMap((dir) => collectJsFiles(dir));
    const seen = new Set(seeds);
    const queue: string[] = [...seeds];
    const staticGraph = new Map<string, string[]>();
    while (queue.length) {
      const file = queue.shift();
      if (!file) continue;
      const src = readFileSync(file, 'utf8');
      const edges: string[] = [];
      for (const m of src.matchAll(STATIC_IMPORT_RE)) {
        const spec = m[1];
        if (!spec) continue;
        const target = resolve(dirname(file), spec);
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

  void it('keeps tests/unit mock/loopback-only with zero external domains', () => {
    const findings = mockOnly.run(REPO_ROOT).filter((f) => f.path.startsWith('tests/unit/'));
    assert.deepEqual(findings, []);
  });

  void it('enforces consistent formal recording stop gate between cli.mjs and qa-cli.mjs', () => {
    const cliSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/cli.mts'), 'utf8');
    const qaCliSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/qa-cli.mts'), 'utf8');

    const cliStopMatch = /if \(action === 'stop'\) \{([\s\S]*?)session\.stop\(/.exec(cliSrc);
    const qaFinishMatch = /export async function finish\(opts(?:\s*:\s*[^)=]+)?\s*=\s*\{\}\) \{([\s\S]*?)session\.stop\(/.exec(qaCliSrc);
    assert.ok(cliStopMatch, 'cli.mjs record stop block not found');
    assert.ok(qaFinishMatch, 'qa-cli.mjs finish block not found');

    const cliStopGuard = cliStopMatch[1] ?? '';
    const qaFinishGuard = qaFinishMatch[1] ?? '';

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
      false,
      'cli.mjs must not skip assertFormalRecordingStop when explore=true',
    );
    assert.equal(
      /!\w+\.explore/.test(qaFinishGuard),
      false,
      'qa-cli.mjs must not skip assertFormalRecordingStop when explore=true',
    );
  });
});
