import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appendStep,
  classifyEnvironmentBlocker,
  compileDraftSteps,
  dragStep,
  gateOfDraft,
  isModalDismissalStep,
  isWriteOperation,
  looksLikeLoginDraft,
  syncExposedRefs,
  validateActionRef,
} from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import type {
  Draft,
  ExposedRefEntry,
  RefEntry,
} from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import {
  capStringResult,
  MAX_RAW_OUTPUT_CHARS,
} from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';
import { compactReplaySteps } from '../../skills/autoskill/app/autoskill/recorder/session.mts';
import type { RecordingStep } from '../../skills/autoskill/app/autoskill/recorder/session-state.mts';
import { BUDGET_TIERS, simulateBudgetTier } from '../../plugin/context-budget.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';

interface StaleRefErrorShape {
  code?: unknown;
  details?: { reason?: unknown };
}

function asStaleRefError(err: unknown): StaleRefErrorShape {
  assert.ok(err && typeof err === 'object');
  return err as StaleRefErrorShape;
}

function makeTempRoot(prefix = 'autoskill-ecom-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockHostEnv({ contextWindow = 128_000, usedTokens = 0 } = {}) {
  const session = {
    id: 'host-ecom-session-1',
    requestContext: () => ({ contextWindow }),
  };
  const agent = { session };
  const ctx = {
    get(key: string) {
      if (key === 'tokenMeter') {
        return { measure: () => ({ totalTokens: usedTokens }) };
      }
      return undefined;
    },
  };
  return { agent, ctx };
}

function makeDraftFixture(overrides: Partial<Draft> = {}): Draft {
  return {
    turn: null,
    session: 'ecom-fixture',
    host_session_id: '',
    task_session_id: '',
    agent_id: '',
    binding_id: '',
    project_id: '',
    mode: 'execute',
    design_id: '',
    scenario_id: '',
    design_hash: '',
    start_url: '',
    last_url: '',
    start_url_inherited: false,
    steps: [],
    actions: [],
    step_count: 0,
    refs: {},
    snapshot_rev: 0,
    exposed_rev: 0,
    exposed_refs: {},
    context: [],
    active_frames: [],
    secrets: [],
    write_ops: 0,
    login_draft: null,
    blocker: null,
    builtins: null,
    token_values: {},
    chain: [],
    path: null,
    entry: null,
    start_url_explicit: false,
    env_failures: 0,
    unreported: 0,
    updated_at: '',
    ...overrides,
  };
}

void test('syncExposedRefs & validateActionRef: 电商多页面切换与重渲染漂移抛出对应 stale_ref', () => {
  const homeUrl = 'https://shop.example.com/';
  const detailUrl = 'https://shop.example.com/product/sku-1001';
  const payIframeUrl = 'https://pay.example.com/checkout/frame';

  const draft: {
    session: string;
    start_url: string;
    last_url: string;
    refs: Record<string, RefEntry>;
    exposed_refs: Record<string, ExposedRefEntry>;
    snapshot_rev: number;
    exposed_rev: number;
  } = {
    session: 'ecom-nav',
    start_url: homeUrl,
    last_url: homeUrl,
    refs: {
      e1: { role: 'link', name: '蓝牙降噪耳机' },
      e2: { role: 'button', name: '立即购买' },
      f1e3: { role: 'button', name: '确认支付' },
    },
    exposed_refs: {},
    snapshot_rev: 0,
    exposed_rev: 0,
  };

  // 1) 首页快照暴露 e1 / e2
  syncExposedRefs(
    draft,
    {
      url: homeUrl,
      snapshot: '- link "蓝牙降噪耳机" [ref=e1]\n- button "立即购买" [ref=e2]',
    },
    {},
    { url: homeUrl },
  );
  assert.equal(validateActionRef(draft, '@e1', { currentUrl: homeUrl }).ok, true);

  // 2) 首页 -> 商品详情页：URL 变化后旧 ref 报错 url_changed
  assert.throws(
    () => validateActionRef(draft, '@e1', { currentUrl: detailUrl }),
    (err: unknown) => {
      const stale = asStaleRefError(err);
      assert.equal(stale.code, 'stale_ref');
      assert.equal(stale.details?.reason, 'url_changed');
      return true;
    },
  );

  // 3) 商品详情页新快照：旧 e1 被标记 url_changed，新 e2 暴露且 f1e3 在支付 iframe 内
  draft.last_url = detailUrl;
  syncExposedRefs(
    draft,
    {
      url: detailUrl,
      snapshot: '- button "立即购买" [ref=e2]\n- button "确认支付" [ref=f1e3]',
    },
    {},
    { url: detailUrl },
  );
  assert.equal(validateActionRef(draft, '@e2', { currentUrl: detailUrl }).ok, true);

  // 支付 iframe 切换 URL 也应触发 url_changed
  assert.throws(
    () => validateActionRef(draft, '@f1e3', { currentUrl: payIframeUrl }),
    (err: unknown) => {
      const stale = asStaleRefError(err);
      assert.equal(stale.code, 'stale_ref');
      assert.equal(stale.details?.reason, 'url_changed');
      return true;
    },
  );

  // 4) Vue/React 重渲染导致 button 文案漂移（e2 从「立即购买」变成「已售罄」）：target_drifted
  draft.refs = {
    e2: { role: 'button', name: '已售罄' },
  };
  syncExposedRefs(
    draft,
    { url: detailUrl, snapshot: '- button "已售罄" [ref=e2]' },
    { partial: false },
    { silent: true, url: detailUrl },
  );
  assert.equal(draft.exposed_refs.e2?.stale, true);
  assert.equal(draft.exposed_refs.e2?.stale_reason, 'target_drifted');
  assert.throws(
    () => validateActionRef(draft, '@e2', { currentUrl: detailUrl }),
    (err: unknown) => {
      const stale = asStaleRefError(err);
      assert.equal(stale.code, 'stale_ref');
      assert.equal(stale.details?.reason, 'target_drifted');
      return true;
    },
  );

  // 5) 再次重渲染后 f1e3 从 DOM 中移除：missing_in_dom / missing_ref
  syncExposedRefs(
    draft,
    { url: detailUrl, snapshot: '- button "已售罄" [ref=e2]' },
    { partial: false },
    { silent: true, url: detailUrl },
  );
  assert.equal(draft.exposed_refs.f1e3?.stale, true);
  assert.equal(draft.exposed_refs.f1e3?.stale_reason, 'missing_in_dom');
  assert.throws(
    () => validateActionRef(draft, '@f1e3', { currentUrl: detailUrl }),
    (err: unknown) => {
      const stale = asStaleRefError(err);
      assert.equal(stale.code, 'stale_ref');
      assert.equal(stale.details?.reason, 'missing_ref');
      return true;
    },
  );
});

void test('isModalDismissalStep & isWriteOperation: 电商弹窗关闭与读写动作分类', () => {
  // Modal dismissal: Element UI / Ant Design / Escape
  assert.equal(isModalDismissalStep('click', ['click', '.el-dialog__close']), true);
  assert.equal(isModalDismissalStep('click', ['click', '.ant-modal-close']), true);
  assert.equal(isModalDismissalStep('press', ['press', 'Escape']), true);
  assert.equal(isModalDismissalStep('press', ['press', '@e1', 'Esc']), true);
  assert.equal(isModalDismissalStep('click', ['click', 'button=提交订单']), false);

  // Write vs non-write operations
  assert.equal(
    isWriteOperation('click', ['click', '@e1'], { role: 'link', href: 'https://shop.example.com/deals' }),
    false,
  );
  assert.equal(
    isWriteOperation('click', ['click', '@e2'], { role: 'link', href: 'javascript:void(0)' }),
    true,
  );
  assert.equal(isWriteOperation('fill', ['fill', '@e3', '2']), true);
  assert.equal(isWriteOperation('select', ['select', '@e4', '顺丰速运']), true);
  assert.equal(isWriteOperation('upload', ['upload', '@e5', '/tmp/id.png']), true);
  assert.equal(isWriteOperation('press', ['press', '@e6', 'Enter']), true);
  assert.equal(isWriteOperation('press', ['press', 'Escape']), false);
});

void test('dragStep, looksLikeLoginDraft & gateOfDraft: 滑块/排序拖拽、登录识别与草稿门禁', () => {
  const dragDraft = makeDraftFixture({
    last_url: 'https://shop.example.com/cart',
    refs: {
      e10: { role: 'slider', name: '价格上限滑块' },
      e11: { role: 'listitem', name: '商品A' },
      e12: { role: 'listitem', name: '商品B' },
    },
    exposed_refs: {},
  });
  const sliderStep = dragStep(dragDraft, ['drag', '@e10', 'css=.price-slider-max']);
  assert.equal(sliderStep.action, 'drag');
  assert.deepEqual(sliderStep.locators, [{ by: 'role', role: 'slider', name: '价格上限滑块' }]);
  assert.deepEqual(sliderStep.destination, [{ by: 'css', value: '.price-slider-max' }]);

  const reorderStep = dragStep(dragDraft, ['drag', '@e11', '@e12']);
  assert.deepEqual(reorderStep.locators, [{ by: 'role', role: 'listitem', name: '商品A' }]);
  assert.deepEqual(reorderStep.destination, [{ by: 'role', role: 'listitem', name: '商品B' }]);

  // 登录草稿识别
  assert.equal(looksLikeLoginDraft({ start_url: 'https://shop.example.com/home', steps: [] }), false);
  assert.equal(
    looksLikeLoginDraft({
      start_url: 'https://shop.example.com/login',
      steps: [{ action: 'click', locators: [{ by: 'css', value: '#submit' }] }],
    }),
    true,
  );
  assert.equal(
    looksLikeLoginDraft({
      start_url: 'https://shop.example.com/checkout',
      steps: [{ action: 'fill', locators: [{ by: 'css', value: 'input[name="password"]' }], value: 'secret' }],
    }),
    true,
  );

  // gateOfDraft 三态
  assert.equal(gateOfDraft({ session: 's1', steps: [], write_ops: 0 }).gate, 'READ_ONLY');
  assert.equal(gateOfDraft({ session: 's1', steps: [], write_ops: 0 }).can_stop, true);

  const pendingGate = gateOfDraft({ session: 's2', steps: [{ action: 'fill' }], write_ops: 2 });
  assert.equal(pendingGate.gate, 'PENDING_VERIFY');
  assert.equal(pendingGate.can_stop, false);

  const blockedGate = gateOfDraft({
    session: 's3',
    steps: [{ action: 'captcha' }],
    write_ops: 1,
    blocker: { category: 'captcha_failed', reason: '验证码识别失败' },
  });
  assert.equal(blockedGate.gate, 'BLOCKED');
  assert.equal(blockedGate.can_stop, true);
});

void test('compileDraftSteps & compactReplaySteps: 剔除冗余导航与失败断言、折叠重复 fill/goto、提取尾部断言与空动作补 goto', () => {
  const startUrl = 'https://shop.example.com/cart';
  const rawSteps: Record<string, unknown>[] = [
    { action: 'goto', url: startUrl, mode: 'execute' },
    { action: 'goto', url: startUrl, mode: 'execute' },
    { action: 'fill', locators: [{ by: 'css', value: '#qty' }], value: '1', mode: 'execute' },
    { action: 'fill', locators: [{ by: 'css', value: '#qty' }], value: '3', mode: 'execute' },
    { action: 'goto', url: 'https://shop.example.com/checkout', mode: 'execute' },
    { action: 'goto', url: 'https://shop.example.com/checkout', mode: 'execute' },
    { assertion: { kind: 'contains', expected: '旧金额' }, recording_result: { passed: false } },
    { assertion: { kind: 'contains', expected: '¥299.00' }, recording_result: { passed: true } },
  ];

  const compacted = compactReplaySteps({ start_url: startUrl, steps: rawSteps as unknown as RecordingStep[] });
  assert.equal(compacted.length, 3);
  assert.equal(compacted[0]?.value, '3');
  assert.equal(compacted[1]?.url, 'https://shop.example.com/checkout');
  assert.equal((compacted[2]?.assertion as unknown as { expected?: string } | undefined)?.expected, '¥299.00');

  const compiled = compileDraftSteps(
    {
      start_url: startUrl,
      mode: 'execute',
      design_id: 'TC-ECOM-01',
      steps: rawSteps,
    },
    { startUrl, caseId: 'TC-ECOM-01' },
  );
  assert.equal(compiled.actions.length, 2);
  assert.ok(compiled.actions[0]);
  assert.equal('mode' in compiled.actions[0], false);
  assert.equal(compiled.assertions.length, 1);
  assert.equal((compiled.assertions[0]?.assertion as { expected?: string } | undefined)?.expected, '¥299.00');

  // 空动作列表但有尾部断言时自动补 goto
  const assertOnly = compileDraftSteps(
    {
      start_url: startUrl,
      mode: 'execute',
      design_id: 'TC-ECOM-02',
      steps: [{ assertion: { kind: 'contains', expected: '购物车' }, recording_result: { passed: true } }],
    },
    { startUrl, caseId: 'TC-ECOM-02' },
  );
  assert.deepEqual(assertOnly.actions, [{ action: 'goto', url: startUrl }]);
  assert.equal(assertOnly.assertions.length, 1);
});

void test('appendStep: 主页面 → 支付 iframe → 主页面自动插入 frame_enter 与 frame_exit', () => {
  const root = makeTempRoot('autoskill-iframe-');
  try {
    const session = 'ecom-checkout-frame';
    const baseMeta = {
      root,
      mode: 'execute',
      designId: 'TC-PAY-01',
      designHash: 'hash-pay-01',
      startUrl: 'https://shop.example.com/checkout',
    };

    // 1) 主页面点击「去支付」
    appendStep(
      session,
      { action: 'click', locators: [{ by: 'role', role: 'button', name: '去支付' }] },
      { ...baseMeta, isWrite: true },
    );

    // 2) 进入支付 iframe 填写卡号
    appendStep(
      session,
      {
        action: 'fill',
        locators: [{ by: 'css', value: 'input[name="cardNumber"]' }],
        value: '4242424242424242',
        context: [{ kind: 'frame', frame_url: 'https://pay.example.com/card', locators: [{ by: 'css', value: 'iframe#pay-frame' }] }],
      },
      { ...baseMeta, isWrite: true },
    );

    // 3) 回到主页面点击「完成订单」
    const finalDraft = appendStep(
      session,
      {
        action: 'click',
        locators: [{ by: 'role', role: 'button', name: '完成订单' }],
        context: [],
      },
      { ...baseMeta, isWrite: true },
    );

    const actions = finalDraft.steps.map((s) => s.action);
    assert.deepEqual(actions, ['click', 'frame_enter', 'fill', 'frame_exit', 'click']);
    assert.equal(finalDraft.steps[1]?.frame_url, 'https://pay.example.com/card');
    assert.equal(finalDraft.steps[3]?.to, 'top');
    assert.deepEqual(finalDraft.active_frames, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test('classifyEnvironmentBlocker: 区分三类环境阻塞并忽略 stale_ref / assertion_failed', () => {
  const root = makeTempRoot('autoskill-blocker-');
  try {
    // 验证码失败
    assert.deepEqual(
      classifyEnvironmentBlocker('验证码图片未能截取', { op: 'captcha', root }),
      { category: 'captcha_failed', reason: '验证码图片未能截取' },
    );

    // 网络错误 / 5xx
    assert.equal(
      classifyEnvironmentBlocker('HTTP 502 Bad Gateway', { statusCode: 502, root })?.category,
      'network_or_5xx',
    );
    assert.equal(
      classifyEnvironmentBlocker('', { pageUrl: 'chrome-error://chromewebdata/', root })?.category,
      'network_or_5xx',
    );

    // 缺失凭据 401/403
    assert.equal(
      classifyEnvironmentBlocker('HTTP 401 Unauthorized', { statusCode: 401, projectId: 'missing-proj', root })?.category,
      'auth_missing_credentials',
    );

    // 忽略 stale_ref / assertion_failed
    assert.equal(
      classifyEnvironmentBlocker({ code: 'stale_ref', message: '引用 @e1 已失效' }, { root }),
      null,
    );
    assert.equal(
      classifyEnvironmentBlocker({ code: 'assertion_failed', message: 'HTTP 500 预期不匹配' }, { statusCode: 500, root }),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test('capStringResult & MAX_RAW_OUTPUT_CHARS: 超长 DOM/HTML/文本返回被截断并标注元数据', () => {
  const normal = '<div>商品详情</div>';
  assert.deepEqual(capStringResult('html', normal), { html: normal });

  const oversized = 'A'.repeat(MAX_RAW_OUTPUT_CHARS + 2500);
  const capped = capStringResult('html', oversized);
  assert.equal(typeof capped.html, 'string');
  assert.equal((capped.html as string).length, MAX_RAW_OUTPUT_CHARS);
  assert.equal(capped.truncated, true);
  assert.equal(capped.total_chars, oversized.length);

  const customCapped = capStringResult('text', 'x'.repeat(200), 64);
  assert.equal(typeof customCapped.text, 'string');
  assert.equal((customCapped.text as string).length, 64);
  assert.equal(customCapped.truncated, true);
  assert.equal(customCapped.total_chars, 200);
});

void test('host-tools 128k 预算: autoskill_browser diag 保留关键字段并限制 distilled_bugs <= 10', async () => {
  const { agent, ctx } = makeMockHostEnv({ contextWindow: 128_000, usedTokens: 10_000 });
  const mockDiag = {
    ok: true,
    data: {
      distilled_bugs: Array.from({ length: 14 }, (_, i) => ({
        title: `缺陷-${i + 1}`,
        detail: 'x'.repeat(200),
      })),
      recent_responses: [{ url: 'https://shop.example.com/api/cart', status: 200 }],
      anomalies: [{ kind: 'zero_byte_document', url: 'https://shop.example.com/empty' }],
      downloads: [{ filename: 'invoice.pdf', status: 'completed' }],
      frames: [{ url: 'https://pay.example.com/card', name: 'pay-frame' }],
      active_dialog: { type: 'alert', message: '库存不足' },
    },
  };

  const service = {
    async read() {
      return null;
    },
    async task() {
      return null;
    },
    async browser() {
      return mockDiag;
    },
  };
  const browserTool = toolDefinitions(service, ctx).find((t) => t.name === 'autoskill_browser');
  assert.ok(browserTool);
  const args = { args: ['diag'] };
  const executed = await browserTool.execute(args, { agent });
  const rendered = browserTool.output.render(args, executed);
  const firstBlock = rendered[0];
  assert.ok(firstBlock);
  const parsed = JSON.parse(firstBlock.text);

  assert.equal(parsed.ok, true);
  assert.ok(Array.isArray(parsed.data.distilled_bugs));
  assert.ok(parsed.data.distilled_bugs.length <= 10);
  assert.ok(Array.isArray(parsed.data.recent_responses));
  assert.ok(Array.isArray(parsed.data.anomalies));
  assert.ok(Array.isArray(parsed.data.downloads));
  assert.ok(Array.isArray(parsed.data.frames));
  assert.deepEqual(parsed.data.active_dialog, { type: 'alert', message: '库存不足' });
});

void test('host-tools 128k 与 minimalRecovery 预算: inventory.scan 与 coverage.gaps 严格不超过 budget.task', async () => {
  const bigScanned = Array.from({ length: 30 }, (_, i) => ({
    url: `https://shop.example.com/page-${i}`,
    title: `电商页面-${i}`,
    controls: Array.from({ length: 12 }, (_, j) => ({ label: `控件-${i}-${j}`, role: 'button' })),
    note: 'N'.repeat(300),
  }));
  const bigGaps = Array.from({ length: 40 }, (_, i) => ({
    id: `GAP-${i + 1}`,
    feature_id: `F-${i + 1}`,
    priority: i < 10 ? 'P0' : 'P1',
    category: 'boundary',
    reason: `缺少边界覆盖验证-${'R'.repeat(180)}`,
  }));

  const makePayload = (operation: string) => ({
    version: 1,
    request_state: 'completed',
    operation,
    request_id: `req-${operation}`,
    identity: { project_id: 'ecom-demo' },
    data:
      operation === 'inventory.scan'
        ? {
            phase: 'inventory',
            scanned_count: bigScanned.length,
            scanned: bigScanned,
            entry_ledger: {
              total: 60,
              scanned_count: 30,
              unscanned_count: 30,
              unscanned_urls: Array.from({ length: 25 }, (_, i) => `https://shop.example.com/next-${i}`),
            },
            summary: { pages: 30, features: 90, controls: 360, transitions: 45 },
          }
        : {
            phase: 'design',
            gaps: {
              total: bigGaps.length,
              by_priority: { P0: 10, P1: 30 },
              items: bigGaps,
            },
            page: { total: bigGaps.length, returned: bigGaps.length, has_more: false },
          },
  });

  const cases = [
    { name: '128k', usedTokens: 10_000, expectedTask: BUDGET_TIERS['128k'].task },
    {
      name: 'minimalRecovery',
      usedTokens: 120_000,
      expectedTask: simulateBudgetTier(128_000, { usedTokens: 120_000 }).task,
    },
  ];

  for (const scenario of cases) {
    const { agent, ctx } = makeMockHostEnv({ contextWindow: 128_000, usedTokens: scenario.usedTokens });
    const service = {
      async read() {
        return null;
      },
      async browser() {
        return null;
      },
      async task(_agent: unknown, req: Record<string, unknown>) {
        return makePayload(String(req.operation ?? ''));
      },
    };
    const taskTool = toolDefinitions(service, ctx).find((t) => t.name === 'autoskill_task');
    assert.ok(taskTool);

    for (const operation of ['inventory.scan', 'coverage.gaps']) {
      const args = { operation, request_id: `${scenario.name}-${operation}`, payload: {} };
      const executed: unknown = await taskTool.execute(args, { agent });
      const rendered: ReadonlyArray<{ text: string }> = taskTool.output.render(args, executed);
      const firstBlock: { text: string } | undefined = rendered[0];
      assert.ok(firstBlock);
      const outputText: string = firstBlock.text;
      assert.ok(
        outputText.length <= scenario.expectedTask,
        `${scenario.name} ${operation} rendered length ${outputText.length} exceeded budget.task ${scenario.expectedTask}`,
      );
      const jsonLine = outputText.split('\n')[0] ?? '';
      JSON.parse(jsonLine);
    }
  }
});
