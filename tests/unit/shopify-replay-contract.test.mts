import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import { closeWarmBrowserPool, PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as ui from '../../skills/autoskill/app/autoskill/replay/ui.mts';
import { startAsyncDemoServer } from '../support/async-demo/server.mts';
import { makeUiCase as buildUiCase } from '../support/case-fixtures.mts';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';

const HAS_CHROME = Boolean(chrome());
const RUN_LONG_SOAK = process.env.AUTOSKILL_LONG_SOAK_TESTS === '1';

interface CrudFixtureState {
  saveCalls: number;
  falseDeleteCalls: number;
  ambiguousSaveCalls: number;
  occludedPayCalls: number;
  bizErrorCalls: number;
  fakePersistCalls: number;
  profileReloads: number;
  persistedNickname: string;
  items: string[];
}

interface CrudFixture {
  state: CrudFixtureState;
  resetState: () => void;
  handler: (req: IncomingMessage, res: ServerResponse) => void;
}

interface SharedConfig {
  base_url: string;
  allowed_origins: string[];
  timeout_seconds: number;
  page_load_seconds: number;
}

interface DriverWithInternals {
  browser?: { isConnected?: () => boolean } | null;
  page?: { isClosed: () => boolean; url: () => string; goto: (url: string) => Promise<unknown>; evaluate: <R>(fn: () => R) => Promise<R> } | null;
  blocked?: unknown[];
  _networkEntries?: unknown[];
  _frameStack?: unknown[];
  reset: (storageState?: unknown, opts?: { targetUrl?: string }) => Promise<unknown>;
  close: () => Promise<unknown>;
}

type AsyncArena = Awaited<ReturnType<typeof startAsyncDemoServer>>;

let sharedCrud: CrudFixture | null = null;
let sharedFixtureServer: Server | null = null;
let sharedFixtureUrl = '';
let sharedArena: AsyncArena | null = null;
let sharedDriver: DriverWithInternals | null = null;
let sharedConfig: SharedConfig | null = null;
let sharedEvidenceDir = '';

before(async () => {
  if (!HAS_CHROME) return;
  process.env.AUTOSKILL_BROWSER = 'system';
  process.env.AUTOSKILL_HEADED = '0';

  sharedCrud = buildCrudFixtureServer();
  const fixture = await startHttpServer(sharedCrud.handler);
  sharedFixtureServer = fixture.server;
  sharedFixtureUrl = fixture.url;

  sharedArena = await startAsyncDemoServer({ port: 0 });
  sharedEvidenceDir = mkdtempSync(join(tmpdir(), 'shopify-contract-ev-'));
  sharedConfig = {
    base_url: sharedFixtureUrl,
    allowed_origins: [new URL(sharedFixtureUrl).origin, new URL(sharedArena.url).origin],
    timeout_seconds: 20,
    page_load_seconds: 90,
  };
  sharedDriver = new PlaywrightDriver(sharedConfig as unknown as ConstructorParameters<typeof PlaywrightDriver>[0], true) as unknown as DriverWithInternals;
  await sharedDriver.reset(null, { targetUrl: sharedFixtureUrl });
});

after(async () => {
  if (sharedDriver) {
    await sharedDriver.close().catch(() => null);
    sharedDriver = null;
  }
  if (sharedEvidenceDir) {
    rmSync(sharedEvidenceDir, { recursive: true, force: true });
    sharedEvidenceDir = '';
  }
  if (sharedArena) {
    const closeArena = sharedArena.close();
    sharedArena.server?.closeAllConnections?.();
    await closeArena;
    sharedArena = null;
  }
  if (sharedFixtureServer) {
    await closeHttpServer(sharedFixtureServer);
    sharedFixtureServer = null;
  }
  await closeWarmBrowserPool().catch(() => null);
});

async function withSharedDriver<T>(
  baseUrl: string,
  fn: (driver: DriverWithInternals, config: SharedConfig, evidenceDir: string) => Promise<T>,
): Promise<T> {
  assert.ok(sharedDriver && sharedConfig);
  if (!sharedDriver.browser?.isConnected?.() || !sharedDriver.page || sharedDriver.page.isClosed()) {
    await sharedDriver.reset(null, { targetUrl: baseUrl });
  }
  sharedConfig.base_url = baseUrl;
  sharedDriver.blocked = [];
  sharedDriver._networkEntries = [];
  sharedDriver._frameStack = [];
  return fn(sharedDriver, sharedConfig, sharedEvidenceDir);
}

function runContractCase(baseUrl: string, caseObj: ReturnType<typeof makeUiCase>) {
  return withSharedDriver(baseUrl, (driver, config, evidenceDir) =>
    ui.runCase(
      driver as unknown as Parameters<typeof ui.runCase>[0],
      caseObj as unknown as Parameters<typeof ui.runCase>[1],
      config as unknown as Parameters<typeof ui.runCase>[2],
      evidenceDir,
      'shot',
    ),
  );
}

async function resetArena(seed: Record<string, unknown> = {}) {
  assert.ok(sharedArena);
  if (sharedDriver?.page && !sharedDriver.page.isClosed()) {
    const curUrl = sharedDriver.page.url() || '';
    if (curUrl.startsWith(sharedArena.url)) {
      await sharedDriver.page.goto('about:blank').catch(() => null);
    }
  }
  sharedArena.resetState(seed);
}

function makeUiCase(
  id: string,
  startUrl: string,
  actions: Record<string, unknown>[],
  assertions: Record<string, unknown>[] = [],
  timeoutSeconds = 10,
) {
  const caseObj = buildUiCase({
    id,
    startUrl,
    actions,
    assertions,
    timeoutSeconds,
    steps: '执行契约动作并校验业务状态',
    expected: '所有契约断言均满足独立证据',
  } as unknown as Parameters<typeof buildUiCase>[0]);
  ir.validate(caseObj.extensions.automation);
  assert.equal(ir.is_replayable(caseObj), true);
  return caseObj;
}

function sendJsonOk(res: ServerResponse, payload: Record<string, unknown> = { ok: true }) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function createFixturePostRoutes(state: CrudFixtureState): Record<string, (req: IncomingMessage, res: ServerResponse) => void> {
  return {
    '/api/preexisting-save': (_req, res) => {
      state.saveCalls += 1;
      sendJsonOk(res);
    },
    '/api/fake-delete': (_req, res) => {
      state.falseDeleteCalls += 1;
      sendJsonOk(res);
    },
    '/api/ambiguous-save': (_req, res) => {
      state.ambiguousSaveCalls += 1;
      sendJsonOk(res);
    },
    '/api/occluded-pay': (_req, res) => {
      state.occludedPayCalls += 1;
      sendJsonOk(res);
    },
    '/api/order-biz-err': (_req, res) => {
      state.bizErrorCalls += 1;
      sendJsonOk(res, { ok: false, code: 'BIZ_ERR', message: '库存不足' });
    },
    '/api/fake-nickname': (_req, res) => {
      state.fakePersistCalls += 1;
      sendJsonOk(res);
    },
    '/api/real-nickname': (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { nickname?: string };
        state.persistedNickname = String(parsed.nickname || '持久化昵称_V2');
        sendJsonOk(res, { ok: true, code: 0, nickname: state.persistedNickname });
      });
    },
    '/api/items/add': (_req, res) => {
      state.items.push(`订单-${state.items.length + 1}`);
      sendJsonOk(res, { ok: true, code: 0, total: state.items.length });
    },
    '/api/items/remove-first': (_req, res) => {
      state.items.shift();
      sendJsonOk(res, { ok: true, code: 0, total: state.items.length });
    },
  };
}

function buildCrudFixtureServer(): CrudFixture {
  const state: CrudFixtureState = {
    saveCalls: 0,
    falseDeleteCalls: 0,
    ambiguousSaveCalls: 0,
    occludedPayCalls: 0,
    bizErrorCalls: 0,
    fakePersistCalls: 0,
    profileReloads: 0,
    persistedNickname: '初始昵称_V1',
    items: ['订单-A', '订单-B'],
  };
  const resetState = () => {
    state.saveCalls = 0;
    state.falseDeleteCalls = 0;
    state.ambiguousSaveCalls = 0;
    state.occludedPayCalls = 0;
    state.bizErrorCalls = 0;
    state.fakePersistCalls = 0;
    state.profileReloads = 0;
    state.persistedNickname = '初始昵称_V1';
    state.items = ['订单-A', '订单-B'];
  };
  const postRoutes = createFixturePostRoutes(state);

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url || '/', 'http://127.0.0.1');
    const postFn = req.method === 'POST' ? postRoutes[pathname] : undefined;
    if (postFn) {
      postFn(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(renderFixturePage(pathname, state));
  };

  return { state, resetState, handler };
}

function renderFixturePage(pathname: string, state: CrudFixtureState): string {
  if (pathname === '/neg-1-preexisting-toast') {
    return `<!doctype html><main>
      <div id="toast" role="status">保存成功</div>
      <button type="button" onclick="fetch('/api/preexisting-save',{method:'POST'})">保存</button>
    </main>`;
  }
  if (pathname === '/neg-2-fake-delete') {
    return `<!doctype html><main>
      <div id="notice" hidden>已删除</div>
      <ul>
        <li class="record-row" data-testid="row-101">记录-101 <button type="button" onclick="fetch('/api/fake-delete',{method:'POST'});document.querySelector('#notice').hidden=false;">删除记录101</button></li>
        <li class="record-row" data-testid="row-102">记录-102</li>
      </ul>
    </main>`;
  }
  if (pathname === '/neg-3-ambiguous-buttons') {
    return `<!doctype html><main>
      <section><h2>基本信息</h2><button type="button" onclick="fetch('/api/ambiguous-save',{method:'POST'})">保存</button></section>
      <section><h2>高级设置</h2><button type="button" onclick="fetch('/api/ambiguous-save',{method:'POST'})">保存</button></section>
    </main>`;
  }
  if (pathname === '/neg-4-occluded-button') {
    return `<!doctype html><main>
      <button id="pay-btn" type="button" style="margin:40px;padding:14px 24px;" onclick="window.__bypassClicked=true;fetch('/api/occluded-pay',{method:'POST'})">确认支付</button>
      <div id="modal-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:9999;display:flex;align-items:center;justify-content:center;color:#fff;">全局处理中遮罩层</div>
    </main>`;
  }
  if (pathname === '/neg-5-http200-biz-error') {
    return `<!doctype html><main>
      <div id="ui-banner">待提交</div>
      <button type="button" onclick="fetch('/api/order-biz-err',{method:'POST'}).then(()=>{document.querySelector('#ui-banner').textContent='请求已返回';})">提交订单</button>
    </main>`;
  }
  if (pathname === '/neg-6-fake-persist') {
    state.profileReloads += 1;
    return `<!doctype html><main>
      <div id="nickname-val" data-testid="nickname-val">${state.persistedNickname}</div>
      <div id="msg"></div>
      <button type="button" onclick="fetch('/api/fake-nickname',{method:'POST'}).then(()=>{document.querySelector('#nickname-val').textContent='未持久化新昵称';document.querySelector('#msg').textContent='修改成功';})">假保存昵称</button>
      <button type="button" onclick="fetch('/api/real-nickname',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nickname:'真实持久化昵称_V2'})}).then(()=>{document.querySelector('#nickname-val').textContent='真实持久化昵称_V2';document.querySelector('#msg').textContent='修改成功';})">真保存昵称</button>
    </main>`;
  }
  if (pathname === '/pos-crud-contract') {
    const rowsHtml = state.items.map((item: string, idx: number) => `<li class="order-item" data-testid="order-item-${idx}">${item}</li>`).join('');
    return `<!doctype html><main>
      <div id="save-toast" hidden>保存成功</div>
      <input id="title-input" aria-label="标题输入" value="草稿标题" />
      <div id="title-preview" data-testid="title-preview">草稿标题</div>
      <button type="button" onclick="document.querySelector('#title-preview').textContent=document.querySelector('#title-input').value;document.querySelector('#save-toast').hidden=false;">保存草稿</button>
      <button type="button" onclick="fetch('/api/items/add',{method:'POST'}).then(()=>location.reload())">新增订单</button>
      <button type="button" onclick="fetch('/api/items/remove-first',{method:'POST'}).then(()=>location.reload())">移除首单</button>
      <ul id="order-list">${rowsHtml}</ul>
    </main>`;
  }
  return '<!doctype html><main>ok</main>';
}

void test('8 anti-false-pass negative tests: all 8 false-pass patterns are intercepted and marked Fail on real Chromium', { skip: !HAS_CHROME }, async (t) => {
  assert.ok(sharedCrud && sharedArena);
  sharedCrud.resetState();
  const { state } = sharedCrud;
  const baseUrl = sharedFixtureUrl;
  const arena = sharedArena;

  await t.test('1. 保存前页面已经存在“保存成功”提示 -> transition/appears 立即拦截判定 Fail', async () => {
    const c = makeUiCase('TC-NEG-01', `${baseUrl}/neg-1-preexisting-toast`, [
      {
        action: 'click',
        target: { role: 'button', name: '保存' },
        expect: {
          kind: 'transition',
          before: { text: '保存成功', visible: false },
          after: { text: '保存成功', visible: true },
          timeout_ms: 300,
        },
      },
    ]);
    const outcome = await runContractCase(baseUrl, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'assertion_failed');
    assert.match(outcome.reason, /before/);
    assert.equal(state.saveCalls, 0);
  });

  await t.test('2. 删除按钮点击成功且弹出“已删除”，但列表记录仍然存在 -> delta/disappears 判定 Fail', async () => {
    const cDelta = makeUiCase('TC-NEG-02A', `${baseUrl}/neg-2-fake-delete`, [
      {
        action: 'click',
        target: { role: 'button', name: '删除记录101' },
        expect: {
          kind: 'delta',
          by: 'css',
          value: '.record-row',
          delta: -1,
          timeout_ms: 250,
        },
      },
    ]);
    const outDelta = await runContractCase(baseUrl, cDelta);
    assert.equal(outDelta.status, 'Fail');
    assert.equal(outDelta.category, 'assertion_failed');
    assert.match(outDelta.reason, /实际变化=0/);

    const cDisappears = makeUiCase('TC-NEG-02B', `${baseUrl}/neg-2-fake-delete`, [
      {
        action: 'click',
        target: { role: 'button', name: '删除记录101' },
        expect: {
          kind: 'disappears',
          by: 'testid',
          value: 'row-101',
          timeout_ms: 250,
        },
      },
    ]);
    const outDisappears = await runContractCase(baseUrl, cDisappears);
    assert.equal(outDisappears.status, 'Fail');
    assert.equal(outDisappears.category, 'assertion_failed');
  });

  await t.test('3. 页面存在两个相同名称的可见“保存”按钮 -> target_ambiguous 拒绝盲点判定 Fail', async () => {
    const c = makeUiCase('TC-NEG-03', `${baseUrl}/neg-3-ambiguous-buttons`, [
      {
        action: 'click',
        target: { role: 'button', name: '保存' },
      },
    ], [
      { assertion: 'visible', by: 'role', value: 'heading', name: '基本信息' },
    ]);
    const outcome = await runContractCase(baseUrl, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'target_ambiguous');
    assert.match(outcome.reason, /target_ambiguous/);
    assert.equal(state.ambiguousSaveCalls, 0);
  });

  await t.test('4. 目标按钮存在但被半透明弹窗/遮罩层遮挡 -> target_occluded 严禁 JS click 穿透判定 Fail', async () => {
    const c = makeUiCase('TC-NEG-04', `${baseUrl}/neg-4-occluded-button`, [
      {
        action: 'click',
        target: { role: 'button', name: '确认支付' },
      },
    ], [
      { assertion: 'visible', by: 'css', value: '#modal-overlay' },
    ]);
    await withSharedDriver(baseUrl, async (driver, config, evidenceDir) => {
      const outcome = await ui.runCase(
        driver as unknown as Parameters<typeof ui.runCase>[0],
        c as unknown as Parameters<typeof ui.runCase>[1],
        config as unknown as Parameters<typeof ui.runCase>[2],
        evidenceDir,
        'shot',
      );
      assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
      assert.equal(outcome.category, 'target_occluded');
      assert.match(outcome.reason, /target_occluded/);
      const bypassed = await driver.page!.evaluate(() => Boolean((globalThis as unknown as { __bypassClicked?: boolean }).__bypassClicked));
      assert.equal(bypassed, false);
      assert.equal(state.occludedPayCalls, 0);
    });
  });

  await t.test('5. 接口返回 HTTP 200 但 JSON 业务体为 { ok: false, code: "BIZ_ERR", message: "库存不足" } -> response 判定 Fail', async () => {
    const c = makeUiCase('TC-NEG-05', `${baseUrl}/neg-5-http200-biz-error`, [
      {
        action: 'click',
        target: { role: 'button', name: '提交订单' },
        expect: {
          kind: 'response',
          url_contains: '/api/order-biz-err',
          status: 200,
          timeout_ms: 1500,
        },
      },
    ]);
    const outcome = await runContractCase(baseUrl, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'assertion_failed');
    assert.match(outcome.reason, /ok=false|库存不足/);
    assert.equal(state.bizErrorCalls, 1);
  });

  await t.test('6. 前端展示“修改成功”且内存 DOM 已改，但 persisted 刷新后恢复原值 -> 判定 Fail', async () => {
    const reloadsBefore = state.profileReloads;
    const c = makeUiCase('TC-NEG-06', `${baseUrl}/neg-6-fake-persist`, [
      {
        action: 'click',
        target: { role: 'button', name: '假保存昵称' },
        expect: {
          kind: 'persisted',
          by: 'testid',
          value: 'nickname-val',
          text: '未持久化新昵称',
          timeout_ms: 1500,
        },
      },
    ]);
    const outcome = await runContractCase(baseUrl, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'assertion_failed');
    assert.match(outcome.reason, /刷新后状态丢失/);
    assert.ok(state.profileReloads >= reloadsBefore + 2);
  });

  await t.test('7. 上一轮 AI 回复包含目标关键词，本轮新回复不包含该关键词 -> reply_completed 判定 Fail', async () => {
    await resetArena({ seed_previous_turn: '上一轮历史结论：ALPHA_ONLY_ROUND_1' });
    const c = makeUiCase('TC-NEG-07', arena.url, [
      { action: 'ai_begin', reply_selector: '[data-role="assistant"]' },
      {
        action: 'fill',
        target: { role: 'textbox', name: '对话输入框' },
        value: '请给出第二轮摘要 [round2-plain]',
      },
      {
        action: 'click',
        target: { role: 'button', name: '发送消息' },
        expect: {
          kind: 'reply_completed',
          contains: 'ALPHA_ONLY_ROUND_1',
          timeout_ms: 5000,
        },
      },
    ]);
    const outcome = await runContractCase(arena.url, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'assertion_failed');
    assert.match(outcome.reason, /本轮新回复未包含 "ALPHA_ONLY_ROUND_1"/);
    assert.equal(arena.getState().stats.duplicate_submissions, 0);
  });

  await t.test('8. 旧长任务 (job-1) 已完成，新提交的长任务 (job-2) 仍在执行中 -> task_completed 锁定新 job-2 判定 Fail 且不重复提交', async () => {
    await resetArena({ seed_completed_job: '历史已完成任务' });
    const c = makeUiCase('TC-NEG-08', arena.url, [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '新提交长耗时任务',
      },
      {
        action: 'fill',
        target: { role: 'spinbutton', name: '任务耗时毫秒' },
        value: '3000',
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'task_completed',
          timeout_ms: 300,
        },
      },
    ]);
    const outcome = await runContractCase(arena.url, c);
    assert.equal(outcome.status, 'Fail', `unexpected: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.category, 'assertion_failed');
    assert.match(outcome.reason, /job-2 仍在执行中/);
    const snap = arena.getState();
    assert.equal(snap.stats.job_submissions, 1);
    assert.equal(snap.stats.duplicate_submissions, 0);
  });
});

void test('10 business assertions & 7-stage structured action evidence pass end-to-end on real Chromium', { skip: !HAS_CHROME }, async () => {
  assert.ok(sharedCrud);
  sharedCrud.resetState();
  const baseUrl = sharedFixtureUrl;

  const crudCase = makeUiCase(
    'TC-POS-CRUD',
    `${baseUrl}/pos-crud-contract`,
    [
      {
        action: 'fill',
        target: { role: 'textbox', name: '标题输入' },
        value: '正式发布标题',
      },
      {
        action: 'click',
        target: { role: 'button', name: '保存草稿' },
        expect: {
          kind: 'transition',
          before: { text: '保存成功', visible: false },
          after: { text: '保存成功', visible: true },
          timeout_ms: 3000,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '新增订单' },
        expect: {
          kind: 'delta',
          by: 'css',
          value: '.order-item',
          delta: 1,
          timeout_ms: 4000,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '移除首单' },
        expect: {
          kind: 'disappears',
          text: '订单-A',
          timeout_ms: 4000,
        },
      },
    ],
    [
      { assertion: 'appears', by: 'css', value: '#order-list', allow_existing: true },
      { assertion: 'count', by: 'css', value: '.order-item', expected: { eq: 2, min: 1, max: 5 } },
    ],
  );

  const crudOutcome = await runContractCase(baseUrl, crudCase);
  assert.equal(crudOutcome.status, 'Pass');
  assert.equal(crudOutcome.actions_total, 4);
  assert.equal(crudOutcome.actions_verified, 4);
  assert.equal(crudOutcome.assertions_total, 5);
  assert.equal(crudOutcome.assertions_passed, 5);
  assert.equal(crudOutcome.cold_replay, true);
  assert.equal(crudOutcome.evidence_complete, true);
  assert.ok(crudOutcome.action_evidence);
  assert.equal(crudOutcome.action_evidence.length, 4);
  for (const ev of crudOutcome.action_evidence) {
    assert.equal(ev.execution_count, 1);
    assert.equal(ev.verified, true);
    assert.ok(typeof ev.duration_ms === 'number');
    assert.ok(ev.before && ev.after);
    assert.ok(Array.isArray(ev.network_receipt));
  }

  const persistCase = makeUiCase(
    'TC-POS-PERSIST',
    `${baseUrl}/neg-6-fake-persist`,
    [
      {
        action: 'click',
        target: { role: 'button', name: '真保存昵称' },
        expect: {
          kind: 'response',
          url_contains: '/api/real-nickname',
          status: 200,
          code: 0,
          timeout_ms: 3000,
        },
      },
    ],
    [
      {
        assertion: 'changed',
        by: 'testid',
        value: 'nickname-val',
        to: '真实持久化昵称_V2',
        timeout_ms: 3000,
      },
      {
        assertion: 'persisted',
        by: 'testid',
        value: 'nickname-val',
        text: '真实持久化昵称_V2',
        timeout_ms: 5000,
      },
    ],
  );
  const persistOutcome = await runContractCase(baseUrl, persistCase);
  assert.equal(persistOutcome.status, 'Pass', `persist failed: ${persistOutcome.reason} ${JSON.stringify(persistOutcome.assertions)}`);
  assert.equal(persistOutcome.evidence_complete, true);
  assert.equal(persistOutcome.assertions_total, 3);
  assert.equal(persistOutcome.assertions_passed, 3);
  const persistReceipt = (persistOutcome.action_evidence?.[0]?.network_receipt ?? []) as Array<{ url: string; status: number }>;
  assert.ok(persistReceipt.some((r) => r.url.includes('/api/real-nickname') && r.status === 200));
});

void test('async-demo offline arena: multi-turn, append bubbles, delayed, pause/resume, SSE drop reconnect, job progress, fail/cancel & artifact download', { skip: !HAS_CHROME }, async (t) => {
  assert.ok(sharedArena);
  const arena = sharedArena;

  await t.test('多轮对话 + 追加式消息 + 延迟回复 + 中途暂停自动恢复 + JSON 回复 + SSE 断线自动重连', async () => {
    await resetArena();
    const chatCase = makeUiCase(
      'TC-ASYNC-CHAT',
      arena.url,
      [
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第一轮流式消息',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            contains: ['收到第 1 轮输入', '[STREAM-OK]'],
            timeout_ms: 8000,
          },
        },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第二轮追加气泡 [append]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            contains: ['第 2 轮第一段分析', '[APPEND-OK]'],
            timeout_ms: 8000,
          },
        },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第三轮延迟思考 [delay:200]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            contains: '[DELAY-OK]',
            timeout_ms: 8000,
          },
        },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第四轮暂停后继续 [pause-auto]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            contains: ['暂停前首段流式输出', '[PAUSE-RESUME-OK]'],
            timeout_ms: 10000,
          },
        },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第五轮 SSE 断线恢复 [drop-sse]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            contains: ['断线期间服务端持续生成', '[SSE-RECONNECT-OK]'],
            timeout_ms: 10000,
          },
        },
        { action: 'ai_begin', reply_selector: '[data-role="assistant"]' },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第六轮手动暂停后点击继续 [pause-manual]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'appears',
            target: { css: '[data-testid="chat-status"][data-turn-status="paused"]' },
            text: 'paused',
            timeout_ms: 6000,
          },
        },
        {
          action: 'click',
          target: { role: 'button', name: '继续生成' },
          expect: {
            kind: 'reply_completed',
            contains: ['等待手动恢复首段', '[MANUAL-RESUME-OK]'],
            timeout_ms: 8000,
          },
        },
        {
          action: 'fill',
          target: { role: 'textbox', name: '对话输入框' },
          value: '第七轮结构化响应 [json]',
        },
        {
          action: 'click',
          target: { role: 'button', name: '发送消息' },
          expect: {
            kind: 'reply_completed',
            json: { verdict: 'approved', turn: 7, ok: true },
            timeout_ms: 8000,
          },
        },
      ],
      [],
      15,
    );

    const outcome = await runContractCase(arena.url, chatCase);
    assert.equal(outcome.status, 'Pass', `pass failed: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.evidence_complete, true);
    const snap = arena.getState();
    assert.equal(snap.turns.length, 7);
    assert.equal(snap.stats.duplicate_submissions, 0);
    assert.ok(snap.stats.sse_drops_triggered >= 1);
    const uniqueTurnIds = new Set(snap.turns.map((turn: { turn_id: string }) => turn.turn_id));
    const uniqueMsgIds = new Set(snap.messages.map((msg: { message_id: string }) => msg.message_id));
    assert.equal(uniqueTurnIds.size, 7);
    assert.equal(uniqueMsgIds.size, snap.messages.length);
  });

  await t.test('长任务 SSE 断线恢复 + 0%→30%→70%→100% 终态 + 本地结果文件下载与 SHA256 核验 + 失败/取消状态', async () => {
    await resetArena();
    const jobCase = makeUiCase('TC-ASYNC-JOB', arena.url, [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '断线重连批处理 [drop-sse]',
      },
      {
        action: 'fill',
        target: { role: 'spinbutton', name: '任务耗时毫秒' },
        value: '200',
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'task_completed',
          has_artifact: true,
          result_contains: '100%',
          timeout_ms: 10000,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '校验结果文件' },
        expect: {
          kind: 'appears',
          by: 'testid',
          value: 'artifact-preview',
          text: 'VERIFIED_JOB_1',
          timeout_ms: 5000,
        },
      },
    ]);

    const outcome = await runContractCase(arena.url, jobCase);
    assert.equal(outcome.status, 'Pass', `pass failed: ${outcome.status} / ${outcome.category} / ${outcome.reason}`);
    assert.equal(outcome.evidence_complete, true);

    const snap = arena.getState();
    assert.equal(snap.jobs.length, 1);
    assert.equal(snap.stats.duplicate_submissions, 0);
    assert.ok(snap.stats.sse_drops_triggered >= 1);

    const job = snap.jobs[0];
    assert.ok(job && job.artifact);
    const dlResp = await fetch(`${arena.url}${job.artifact.download_url}`);
    assert.equal(dlResp.status, 200);
    const dlBuf = Buffer.from(await dlResp.arrayBuffer());
    const actualSha = createHash('sha256').update(dlBuf).digest('hex');
    assert.equal(actualSha, job.artifact.sha256);
    const dlJson = JSON.parse(dlBuf.toString('utf8'));
    assert.equal(dlJson.job_id, 'job-1');
    assert.equal(dlJson.status, 'succeeded');

    // Verify failing job causes task_completed to Fail immediately on terminal error.
    const failJobCase = makeUiCase('TC-ASYNC-JOB-FAIL', arena.url, [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '异常批处理任务 [fail]',
      },
      {
        action: 'fill',
        target: { role: 'spinbutton', name: '任务耗时毫秒' },
        value: '150',
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'task_completed',
          timeout_ms: 6000,
        },
      },
    ]);
    const failOutcome = await runContractCase(arena.url, failJobCase);
    assert.equal(failOutcome.status, 'Fail');
    assert.match(failOutcome.reason, /job-2.*failed/);

    // Verify user cancellation transitions job to cancelled.
    await resetArena();
    const cancelCase = makeUiCase('TC-ASYNC-JOB-CANCEL', arena.url, [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '待取消长任务 [cancel]',
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'appears',
          by: 'role',
          value: 'button',
          name: '取消任务',
          timeout_ms: 5000,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '取消任务' },
        expect: {
          kind: 'appears',
          target: { css: '[data-job-status="cancelled"]' },
          text: '状态: cancelled',
          timeout_ms: 5000,
        },
      },
    ]);
    const cancelOutcome = await runContractCase(arena.url, cancelCase);
    assert.equal(cancelOutcome.status, 'Pass');
    assert.equal(arena.getState().jobs[0]?.status, 'cancelled');
    assert.equal(arena.getState().stats.duplicate_submissions, 0);
  });
});

void test('async-demo >300s timeout_ms (320,000ms) contract plumbing passes quickly on real Chromium', { skip: !HAS_CHROME }, async () => {
  await resetArena();
  assert.ok(sharedArena);
  const arena = sharedArena;
  const longTimeoutMs = 320_000;
  const shortDurationMs = 250;
  const longConfigCase = makeUiCase(
    'TC-ASYNC-LONG-TIMEOUT-CONFIG',
    arena.url,
    [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '超长超时配置透传校验任务',
      },
      {
        action: 'fill',
        target: { role: 'spinbutton', name: '任务耗时毫秒' },
        value: String(shortDurationMs),
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'task_completed',
          has_artifact: true,
          result_contains: '100%',
          timeout_ms: longTimeoutMs,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '校验结果文件' },
        expect: {
          kind: 'appears',
          by: 'testid',
          value: 'artifact-preview',
          text: 'VERIFIED_JOB_1',
          timeout_ms: 5000,
        },
      },
    ],
    [],
    330,
  );

  const actionExpect = (longConfigCase.extensions.automation.actions[2] as { expect?: { timeout_ms?: number } } | undefined)?.expect;
  assert.ok((actionExpect?.timeout_ms ?? 0) > 300_000);
  const outcome = await runContractCase(arena.url, longConfigCase);
  assert.equal(outcome.status, 'Pass', `>300s timeout plumbing failed: ${outcome.reason || ''}`);
  assert.equal(outcome.actions_total, 4);
  assert.equal(outcome.actions_verified, 4);
  assert.equal(outcome.assertions_total, 2);
  assert.equal(outcome.assertions_passed, 2);
  assert.equal(outcome.evidence_complete, true);

  const snap = arena.getState();
  assert.equal(snap.stats.job_submissions, 1);
  assert.equal(snap.stats.duplicate_submissions, 0);
  const longJob = snap.jobs[0];
  assert.ok(longJob && longJob.artifact);
  assert.equal(longJob.status, 'succeeded');
  assert.equal(longJob.progress, 100);

  const artifactResp = await fetch(`${arena.url}${longJob.artifact.download_url}`);
  assert.equal(artifactResp.status, 200);
  const artifactJson = (await artifactResp.json()) as { job_id: string };
  assert.equal(artifactJson.job_id, 'job-1');
});

void test('async-demo >300s (305,000ms) real wall-clock timer wait test on real Chromium without fake clock', { skip: !HAS_CHROME || !RUN_LONG_SOAK }, async () => {
  await resetArena();
  assert.ok(sharedArena);
  const arena = sharedArena;
  const realDurationMs = 305_000;
  const longCase = makeUiCase(
    'TC-ASYNC-LONG-305S',
    arena.url,
    [
      {
        action: 'fill',
        target: { role: 'textbox', name: '任务名称' },
        value: '超长305秒离线确定性任务 [long-305s]',
      },
      {
        action: 'fill',
        target: { role: 'spinbutton', name: '任务耗时毫秒' },
        value: String(realDurationMs),
      },
      {
        action: 'click',
        target: { role: 'button', name: '提交长任务' },
        expect: {
          kind: 'task_completed',
          has_artifact: true,
          result_contains: '100%',
          timeout_ms: 360_000,
        },
      },
      {
        action: 'click',
        target: { role: 'button', name: '校验结果文件' },
        expect: {
          kind: 'appears',
          by: 'testid',
          value: 'artifact-preview',
          text: 'VERIFIED_JOB_1',
          timeout_ms: 10_000,
        },
      },
    ],
    [],
    370,
  );

  const wallStart = Date.now();
  const outcome = await runContractCase(arena.url, longCase);
  const wallElapsedMs = Date.now() - wallStart;

  assert.equal(outcome.status, 'Pass', `305s real wait failed: ${outcome.reason || ''}`);
  assert.ok(
    wallElapsedMs >= 300_000,
    `Expected real wall-clock wait >= 300000ms, got ${wallElapsedMs}ms`,
  );
  assert.equal(outcome.actions_total, 4);
  assert.equal(outcome.actions_verified, 4);
  assert.equal(outcome.assertions_total, 2);
  assert.equal(outcome.assertions_passed, 2);
  assert.equal(outcome.evidence_complete, true);

  const snap = arena.getState();
  assert.equal(snap.stats.job_submissions, 1);
  assert.equal(snap.stats.duplicate_submissions, 0);
  const soakJob = snap.jobs[0];
  assert.ok(soakJob && soakJob.artifact);
  assert.equal(soakJob.status, 'succeeded');
  assert.equal(soakJob.progress, 100);

  const artifactResp = await fetch(`${arena.url}${soakJob.artifact.download_url}`);
  assert.equal(artifactResp.status, 200);
  const artifactJson = (await artifactResp.json()) as { job_id: string; elapsed_ms: number };
  assert.equal(artifactJson.job_id, 'job-1');
  assert.ok(artifactJson.elapsed_ms >= 300_000);
});
