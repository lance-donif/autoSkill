import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { after, describe, it } from 'node:test';
import { attachContext } from '../../plugin/host-context.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import { chrome, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import { upsertAccount } from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as ui from '../../skills/autoskill/app/autoskill/replay/ui.mts';
import { closeWarmBrowserPool, PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import {
  handleDesignAppend,
  handleDesignReview,
  handleInventoryScan,
} from '../../skills/autoskill/app/autoskill/server/coverage-routes.mts';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
const shopModPath: string = '../../skills/autoskill/examples/shop-demo/server.mjs';
const { createShopServer } = (await import(shopModPath)) as {
  createShopServer: (opts: { port: number; bugs?: string }) => { server: Server };
};
import { startAsyncDemoServer } from '../support/async-demo/server.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const CHROMIUM_PATH = chrome();
const SKIP_REASON = !CHROMIUM_PATH || !existsSync(CHROMIUM_PATH) ? '需安装 Chromium' : false;

async function startIframeCrudApp() {
  const items: Array<{ id: string; name: string }> = [];
  let loggedIn = false;
  const { url: rawUrl, close } = await startHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      loggedIn = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/items' && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      const filtered = q ? items.filter((item) => item.name.includes(q)) : items;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: filtered }));
      return;
    }
    if (url.pathname === '/api/items' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
      }
      const data = JSON.parse(body || '{}');
      items.push({ id: String(items.length + 1), name: data.name });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/api/items/') && req.method === 'PATCH') {
      const id = url.pathname.split('/').pop();
      let body = '';
      for await (const chunk of req) {
        body += chunk;
      }
      const data = JSON.parse(body || '{}');
      const target = items.find((item) => item.id === id);
      if (target) target.name = data.name;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/api/items/') && req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      const idx = items.findIndex((item) => item.id === id);
      if (idx >= 0) items.splice(idx, 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/frame') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <div id="auth">${loggedIn ? 'AUTHENTICATED' : 'GUEST'}</div>
        <input id="item-name" placeholder="名称" />
        <button id="add-btn">新增</button>
        <input id="search-input" placeholder="搜索" />
        <button id="search-btn">查询</button>
        <ul id="list"></ul>
        <script>
          async function load(q = '') {
            const res = await fetch('/api/items?q=' + encodeURIComponent(q));
            const data = await res.json();
            const ul = document.getElementById('list');
            ul.innerHTML = '';
            for (const item of data.items) {
              const li = document.createElement('li');
              li.innerHTML = '<span class="row-name">' + item.name + '</span>'
                + ' <button class="edit-btn" data-id="' + item.id + '">编辑</button>'
                + ' <button class="del-btn" data-id="' + item.id + '">删除</button>';
              ul.appendChild(li);
            }
            for (const btn of document.querySelectorAll('.edit-btn')) {
              btn.onclick = async () => {
                const next = document.getElementById('item-name').value || '已编辑';
                await fetch('/api/items/' + btn.dataset.id, { method: 'PATCH', body: JSON.stringify({ name: next }) });
                await load();
              };
            }
            for (const btn of document.querySelectorAll('.del-btn')) {
              btn.onclick = async () => {
                await fetch('/api/items/' + btn.dataset.id, { method: 'DELETE' });
                await load();
              };
            }
          }
          document.getElementById('add-btn').onclick = async () => {
            const name = document.getElementById('item-name').value;
            await fetch('/api/items', { method: 'POST', body: JSON.stringify({ name }) });
            document.getElementById('item-name').value = '';
            await load();
          };
          document.getElementById('search-btn').onclick = () => load(document.getElementById('search-input').value);
          load();
        </script></body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <button id="login-btn">登录系统</button>
      <div id="status">${loggedIn ? '已登录' : '未登录'}</div>
      <iframe id="work-frame" src="/frame" width="800" height="500"></iframe>
      <script>
        document.getElementById('login-btn').onclick = async () => {
          await fetch('/api/login', { method: 'POST' });
          document.getElementById('status').textContent = '已登录';
          document.getElementById('work-frame').src = '/frame?t=' + Date.now();
        };
      </script></body></html>`);
  });
  return {
    baseUrl: toBrowserLoopbackUrl(rawUrl),
    close,
  };
}

void describe('Cross-scenario E2E verification suite', () => {
  let sharedDriver: PlaywrightDriver | null = null;

  function acquireSharedDriver(cfg: Record<string, unknown> & { allowed_origins?: string[]; timeout_seconds?: number; page_load_seconds?: number }) {
    if (!sharedDriver) {
      sharedDriver = new PlaywrightDriver(cfg, true);
    } else {
      sharedDriver.config = cfg;
      sharedDriver.allowed = [...(cfg.allowed_origins ?? [])];
      sharedDriver.timeoutMs = Math.round(Number(cfg.timeout_seconds ?? 20) * 1000);
      sharedDriver.loadMs = Math.round(Number(cfg.page_load_seconds ?? 90) * 1000);
    }
    return sharedDriver;
  }

  after(async () => {
    await sharedDriver?.close().catch(() => null);
    sharedDriver = null;
    await closeWarmBrowserPool().catch(() => null);
  });

  void it('E2E-1: 登录 -> iframe -> 新增 -> 查询 -> 编辑 -> 删除 -> 冷启回放', { skip: SKIP_REASON }, async () => {
    const site = await startIframeCrudApp();
    const evidenceDir = mkdtempSync(join(tmpdir(), 'as-e2e1-'));
    const cfg = { base_url: site.baseUrl, timeout_seconds: 15, page_load_seconds: 30, allowed_origins: [site.baseUrl] };
    const driver = acquireSharedDriver(cfg);
    try {
      await driver.reset(null, { targetUrl: site.baseUrl });
      const frameCtx = [{ kind: 'frame', locators: [{ by: 'css', value: '#work-frame' }] }];
      const crudLifecycleCase = builder.ui_case('TC-E2E1', '登录与iframe内增删改查闭环', {
        start_url: site.baseUrl,
        actions: [
          { action: 'click', locators: [{ by: 'css', value: '#login-btn' }] },
          { action: 'fill', context: frameCtx, locators: [{ by: 'css', value: '#item-name' }], value: '商品A' },
          { action: 'click', context: frameCtx, locators: [{ by: 'css', value: '#add-btn' }] },
          { action: 'fill', context: frameCtx, locators: [{ by: 'css', value: '#search-input' }], value: '商品A' },
          { action: 'click', context: frameCtx, locators: [{ by: 'css', value: '#search-btn' }] },
          { action: 'fill', context: frameCtx, locators: [{ by: 'css', value: '#item-name' }], value: '商品A-改' },
          { action: 'click', context: frameCtx, locators: [{ by: 'css', value: '.edit-btn' }] },
          { action: 'click', context: frameCtx, locators: [{ by: 'css', value: '.del-btn' }] },
          { action: 'reload' },
        ],
        assertions: [
          { assertion: 'text', locators: [{ by: 'css', value: '#status' }], expected: '已登录' },
          { assertion: 'not_contains', context: frameCtx, locators: [{ by: 'css', value: '#list' }], expected: '商品A-改' },
        ],
      });
      const res = await ui.runCase(driver as unknown as Parameters<typeof ui.runCase>[0], crudLifecycleCase, cfg, evidenceDir, 'crud-lifecycle');
      assert.equal(res.status, 'Pass');
    } finally {
      rmSync(evidenceDir, { recursive: true, force: true });
      await site.close();
    }
  });

  void it('E2E-2: DSH -> 盘点 -> 冻结 -> 接口验证 -> 报告投影核验', async () => {
    await withTempWorkspace(async (root) => {
      const { server: shop } = createShopServer({ port: 0, bugs: 'none' });
      await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', () => resolve()));
      const shopUrl = toBrowserLoopbackUrl(`http://127.0.0.1:${(shop.address() as AddressInfo).port}`);
      try {
        projects.createProject('shop', shopUrl, '', 'shop', root);
        const scan = await handleInventoryScan('shop', {
          url: shopUrl,
          module: '订单',
          visible_controls: [{ feature_id: 'F-ORD', role: 'button', label: '查询订单', selector: '#search-btn' }],
        });
        assert.equal(scan.project_id, 'shop');

        const appRes = await handleDesignAppend('shop', {
          features: [{
            id: 'F-ORD',
            name: '订单查询',
            module: '订单',
            kind: 'api',
            scenarios: [
              { id: 'S-ORD-1', type: '正常', name: '接口返回商品列表' },
              { id: 'S-ORD-2', type: '异常', name: '非法参数返回错误码' },
            ],
          }],
          cases: [
            {
              id: 'TC-API-1',
              feature_id: 'F-ORD',
              scenario: 'S-ORD-1',
              module: '订单',
              title: '验证商品列表接口',
              preconditions: '服务可用',
              steps: ['1. 调用商品接口'],
              expected: ['1. 返回200及商品数组'],
            },
            {
              id: 'TC-API-2',
              feature_id: 'F-ORD',
              scenario: 'S-ORD-2',
              module: '订单',
              title: '验证非法参数拦截',
              preconditions: '服务可用',
              steps: ['1. 传非法参数调用接口'],
              expected: ['1. 返回错误提示'],
            },
          ],
        }, 'e2e2');
        assert.ok(appRes.design || appRes.project_id);

        const revRes = await handleDesignReview('shop', { freeze: true }, 'e2e2');
        assert.equal(revRes.approved, true);
        assert.ok(revRes.design_version);

        const apiCase = builder.api_case('TC-API-1', '验证商品列表接口', 'GET', '/api/products', {
          status: 200,
          json_equals: { '/ok': true },
        }, { module: '订单' });
        projects.saveCases('shop', [apiCase as unknown as Parameters<typeof projects.saveCases>[1][number]], { root });

        const run = await runner.create('shop', ['TC-API-1'], 'playwright', { apiOnly: true, headed: false });
        const done = await runner.execute(run.id);
        assert.ok(['Pass', 'Fail', 'Blocked'].includes(done.status));

        const host = { get: () => ({ measure: () => ({ totalTokens: 0 }) }) };
        const agent = { session: { id: 'e2e2', requestContext: () => ({ contextWindow: 128000 }) } };
        const taskTool = toolDefinitions({
          read: async () => ({}),
          task: async () => ({
            ok: true,
            operation: 'coverage.gaps',
            request_state: 'completed',
            data: { lifecycle_phase: 'DESIGNING', gaps: { total: 1, by_priority: { P0: 1 }, items: [{ id: 'F-ORD' }] } },
          }),
          browser: async () => ({}),
        }, host).find((item) => item.name === 'autoskill_task');
        assert.ok(taskTool);
        const projVal = await taskTool.execute({ operation: 'coverage.gaps', request_id: 'g1', payload: {} }, { agent });
        const rendered = JSON.parse(taskTool.output.render({ operation: 'coverage.gaps', request_id: 'g1', payload: {} }, structuredClone(projVal))[0]!.text);
        assert.deepEqual(rendered.data.gaps, { total: 1, by_priority: { P0: 1 } });
      } finally {
        await closeHttpServer(shop);
      }
    });
  });

  void it('E2E-3: 共享项目 -> 复用资产 -> 并发回归 -> 缺陷注入失败 -> 恢复通过', async () => {
    await withTempWorkspace(async (root) => {
      let injectDefect = true;
      const srv = await startHttpServer((req, res) => {
        if (req.url === '/api/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, amount: injectDefect ? 99 : 100 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const baseUrl = srv.url;
      try {
        projects.createProject('shared-p', baseUrl, '', 'shared-p', root);
        upsertAccount('acc-1', { username: 'u1', password: 'mock-p1', variables: { buyer: 'u1' } }, root);
        upsertAccount('acc-2', { username: 'u2', password: 'mock-p2', variables: { buyer: 'u2' } }, root);
        const pCfg = projects.config('shared-p', root);
        pCfg.environments = [{ id: 'qa', name: '测试', base_url: baseUrl, account_ids: ['acc-1', 'acc-2'] }];
        projects.setConfig('shared-p', pCfg, root);

        const c1 = builder.api_case('TC-S1', '校验金额接口', 'GET', '/api/health', {
          status: 200,
          json_equals: { '/amount': 100 },
        }, { module: '结算' });
        const c2 = builder.api_case('TC-S2', '校验健康接口', 'GET', '/api/health', {
          status: 200,
          json_equals: { '/ok': true },
        }, { module: '结算' });
        projects.saveCases('shared-p', [c1, c2] as unknown as Parameters<typeof projects.saveCases>[1], { root });

        const q1 = await queueFlow('shared-p', ['TC-S1', 'TC-S2'], 'playwright', { mode: 'api', environmentId: 'qa', pool: true, parallel: 2 });
        assert.equal(q1.length, 2);
        const r1 = await Promise.all(q1.map((run) => runner.execute(run.id)));
        const allResults = r1.flatMap((run) => (run.results ?? []) as Array<{ case_id?: string; status?: string }>);
        assert.ok(r1.some((run) => run.status === 'Fail'));
        assert.ok(allResults.length > 0 ? allResults.some((item) => item.case_id === 'TC-S1' && item.status === 'Fail') : r1.some((run) => run.status === 'Fail'));

        injectDefect = false;
        const retryRun = await runner.create('shared-p', ['TC-S1'], 'playwright', { apiOnly: true, headed: false });
        const retryDone = await runner.execute(retryRun.id);
        assert.equal(retryDone.status, 'Pass');
      } finally {
        await srv.close();
      }
    });
  });

  void it('E2E-4: AI 对话 -> 多轮等待 -> 断线恢复 -> 上下文压缩重注入 -> 继续执行', { skip: SKIP_REASON }, async () => {
    const arena = await startAsyncDemoServer({ port: 0 });
    const evidenceDir = mkdtempSync(join(tmpdir(), 'as-e2e4-'));
    const cfg = { base_url: arena.url, timeout_seconds: 20, page_load_seconds: 30, allowed_origins: [arena.url] };
    const driver = acquireSharedDriver(cfg);
    try {
      await driver.reset(null, { targetUrl: arena.url });
      const aiCase = builder.ui_case('TC-AI', 'AI多轮与断线恢复', {
        start_url: arena.url,
        actions: [
          { action: 'fill', locators: [{ by: 'role', role: 'textbox', name: '对话输入框' }], value: '第一轮流式消息' },
          {
            action: 'click',
            locators: [{ by: 'role', role: 'button', name: '发送消息' }],
            expect: { kind: 'reply_completed', contains: ['收到第 1 轮输入', '[STREAM-OK]'], timeout_ms: 8000 },
          },
          { action: 'fill', locators: [{ by: 'role', role: 'textbox', name: '对话输入框' }], value: '断线重连 [drop-sse]' },
          {
            action: 'click',
            locators: [{ by: 'role', role: 'button', name: '发送消息' }],
            expect: { kind: 'reply_completed', contains: ['[SSE-RECONNECT-OK]'], timeout_ms: 10000 },
          },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'css', value: 'main, body' }], expected: '[SSE-RECONNECT-OK]' },
        ],
      });
      const res = await ui.runCase(driver as unknown as Parameters<typeof ui.runCase>[0], aiCase, cfg, evidenceDir, 'ai');
      assert.equal(res.status, 'Pass');

      type HookFn = (input: { agent: unknown; turn: number; signal: AbortSignal }, next: () => Promise<{ kind: string; messages: unknown[] }>) => Promise<{ messages: unknown[] }>;
      const agent = { session: { surface: { nodes: [] as Array<{ type: string; data: unknown }> }, eventAt: (node: unknown) => node } };
      const hook = attachContext({ on: (_, cb) => cb }, {
        context: async () => ({ status: 'active', binding: { id: 'b-ai' }, summary: { can_stop: false, published_cases: 2 } }),
      }) as HookFn;
      const [first] = (await hook({ agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))).messages;
      assert.ok(first);
      agent.session.surface.nodes.push({ type: 'user/message', data: first });
      assert.equal((await hook({ agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))).messages.length, 0);
      agent.session.surface.nodes.length = 0;
      const reinjected = (await hook({ agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: 'accept', messages: [] }))).messages;
      assert.equal(reinjected.length, 1);
    } finally {
      rmSync(evidenceDir, { recursive: true, force: true });
      await arena.close();
    }
  });
});
