import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply as applyPlugin, FORCE_KILL_TIMEOUT_MS } from '../plugin/index.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as commandInput from '../skills/autoskill/app/autoskill/command-input.mjs';
import { buildBoundedDag, inferTargetPageRole } from '../skills/autoskill/app/autoskill/dependency-graph.mjs';
import { discoverPageControls } from '../skills/autoskill/app/autoskill/recorder/dom-discover.mjs';

// --- P0: Host Safety & Anti-OOM ---

test('P0: plugin force-kill timeout is <= 5s and Cordis host context degrades without throwing on invalid port', async () => {
  assert.ok(FORCE_KILL_TIMEOUT_MS <= 5000, `expected <= 5000ms, got ${FORCE_KILL_TIMEOUT_MS}`);
  const warnings = [];
  const hostCtx = {
    effect() { /* noop */ },
    logger: { warn: (msg) => warnings.push(msg) },
  };
  await assert.doesNotReject(() => applyPlugin(hostCtx, { port: 1 }));
  assert.ok(warnings.some((w) => w.includes('静默跳过')), `expected warn log, got ${JSON.stringify(warnings)}`);
});

test('P0: HostService rejects oversized payloads (>2MB) to prevent host OOM', async () => {
  const huge = 'x'.repeat(2_000_050);
  const service = new HostService(
    { origin: 'http://127.0.0.1:8787', workspace: tmpdir() },
    {
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => huge,
      }),
    },
  );
  await assert.rejects(() => service.request('/api/status'), /响应体过大/);
});

test('P0: toolDefinitions render caps oversized output (>120KB) to protect chat context and memory', () => {
  const defs = toolDefinitions({});
  const browserTool = defs.find((d) => d.name === 'autoskill_browser');
  const hugePayload = { ok: true, data: { result: 'A'.repeat(150_000) } };
  const rendered = browserTool.output.render({}, hugePayload);
  assert.equal(rendered.length, 1);
  assert.ok(rendered[0].text.includes('已截断：返回共 '), 'browser output is cut below the 8,192 chars at which the DSH pruner drops the middle of a result');
  assert.ok(rendered[0].text.length < 5_500);
});

// --- P1: Windows Multi-Encoding Chinese Auto-Decoding ---

test('P1: decodeTextBuffer and readTextAuto decode UTF-8, UTF-8 BOM, UTF-16LE/BE, and GBK Chinese JSON', () => {
  const sample = JSON.stringify({ title: '创建智能体测试计划', cases: [{ name: '配置与发布' }] });

  // 1. UTF-8 plain & BOM
  assert.deepEqual(JSON.parse(commandInput.decodeTextBuffer(Buffer.from(sample, 'utf8'))), JSON.parse(sample));
  const utf8Bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(sample, 'utf8')]);
  assert.deepEqual(JSON.parse(commandInput.decodeTextBuffer(utf8Bom)), JSON.parse(sample));

  // 2. UTF-16LE with BOM (Windows PowerShell Out-File / > default)
  const utf16leBom = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(sample, 'utf16le')]);
  assert.deepEqual(JSON.parse(commandInput.decodeTextBuffer(utf16leBom)), JSON.parse(sample));

  // 3. UTF-16LE without BOM
  const utf16leNoBom = Buffer.from(sample, 'utf16le');
  assert.deepEqual(JSON.parse(commandInput.decodeTextBuffer(utf16leNoBom)), JSON.parse(sample));

  // 4. UTF-16BE with BOM
  const leBytes = Buffer.from(sample, 'utf16le');
  const beBytes = Buffer.alloc(leBytes.length);
  for (let i = 0; i < leBytes.length; i += 2) {
    beBytes[i] = leBytes[i + 1];
    beBytes[i + 1] = leBytes[i];
  }
  const utf16beBom = Buffer.concat([Buffer.from([0xFE, 0xFF]), beBytes]);
  assert.deepEqual(JSON.parse(commandInput.decodeTextBuffer(utf16beBom)), JSON.parse(sample));

  // 5. GBK / CP936 (Windows PowerShell Set-Content / cmd echo > default)
  // "中文" in GBK is 0xD6 0xD0 0xCE 0xC4
  const gbkJson = Buffer.concat([
    Buffer.from('{"name":"', 'ascii'),
    Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]),
    Buffer.from('"}', 'ascii'),
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-enc-'));
  try {
    const file = join(dir, 'plan-gbk.json');
    writeFileSync(file, gbkJson);
    assert.deepEqual(JSON.parse(commandInput.readTextAuto(file)), { name: '中文' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- P2: Playwright-grade Control & Hover Discovery ---

test('P2: discoverPageControls detects hover-revealed card actions and summarizes all control categories', async () => {
  let hovered = false;
  const movedCoords = [];
  const attached = {
    page: {
      mouse: {
        move: (x, y) => {
          movedCoords.push([x, y]);
          hovered = x === 120 && y === 80;
          return Promise.resolve();
        },
      },
      waitForTimeout: () => Promise.resolve(),
    },
    evaluate: async () => ({
      url: 'https://app.test/agents',
      visible_controls: [
        { tag: 'button', role: 'button', label: '创建智能体', selector: '#create-btn', source: 'semantic', in_shadow: false },
        { tag: 'div', role: 'div', label: '自定义筛选', selector: '.filter-pill', source: 'custom_clickable', in_shadow: false },
        ...(hovered
          ? [
            { tag: 'button', role: 'button', label: '发布', selector: '.card-1 .publish-btn', source: 'semantic', in_shadow: false },
            { tag: 'span', role: 'span', label: '下架', selector: '.card-1 .unpublish-btn', source: 'custom_clickable', in_shadow: false },
          ]
          : []),
      ],
      hover_candidates: [{ tag: 'button', role: 'button', label: '发布', selector: '.card-1 .publish-btn' }],
      hover_containers: [{ selector: '.card-1', x: 120, y: 80, label: '客服智能体卡片' }],
      file_inputs: [{ accept: '.png,.pdf', multiple: true, selector: 'input[type="file"]', in_shadow: false }],
      tabs_and_menus: [{ role: 'tab', label: '智能体V2.0', selector: '.tab-v2' }],
      dialogs: [],
      iframes: [{ src: '/embed/preview', name: 'preview', title: '预览', selector: 'iframe' }],
      shadow_roots: 1,
    }),
  };

  const result = await discoverPageControls(attached);
  assert.equal(result.summary.visible_count, 2);
  assert.equal(result.summary.custom_clickable_count, 1);
  assert.equal(result.summary.hover_revealed_count, 2);
  assert.equal(result.summary.file_input_count, 1);
  assert.equal(result.summary.iframe_count, 1);
  assert.equal(result.summary.shadow_roots, 1);
  assert.deepEqual(result.hover_revealed.map((c) => c.label), ['发布', '下架']);
  assert.deepEqual(movedCoords[0], [120, 80]);
});

// --- P3: Universal Entity Lifecycle Closed-Loop ---

test('P3: dependency-graph recognizes universal entity_lifecycle for agents, products, workflows, and tickets', () => {
  assert.equal(inferTargetPageRole('测试创建智能体并完成配置和发布'), 'entity_lifecycle');
  assert.equal(inferTargetPageRole('测试创建商品并完成上架下架全流程'), 'entity_lifecycle');
  assert.equal(inferTargetPageRole('测试订单页'), 'order_page');
  assert.equal(inferTargetPageRole('测试财务报表'), 'report_page');

  const dag = buildBoundedDag({
    targetPage: 'entity_lifecycle',
    prompt: '测试创建智能体全流程',
  });
  assert.equal(dag.lifecycle_policy.continue_into_config_page, true);
  assert.equal(dag.lifecycle_policy.cover_all_defined_states, true);
  assert.equal(dag.lifecycle_policy.discover_hidden_and_hover_controls, true);
  const ids = dag.nodes.map((n) => n.id);
  assert.deepEqual(ids, [
    'N1_discover_controls',
    'N2_create_entity',
    'N3_configure_and_save',
    'N4_publish_or_enable',
    'N5_state_transitions_and_list_verify',
  ]);
  const configNode = dag.nodes.find((n) => n.id === 'N3_configure_and_save');
  assert.equal(configNode.do_not_exit_after_create, true);
});

import { TASK_OPERATIONS, taskRoute } from '../plugin/host-operations.mjs';

test('Hard Gate: autoskill_task exposes native plan.write operation and formats per-step status bar from step 1', () => {
  assert.ok(TASK_OPERATIONS.includes('plan.write'), 'TASK_OPERATIONS must include plan.write');
  const route = taskRoute(
    'plan.write',
    { features: [], cases: [] },
    { host_session_id: 'dsh-1', project_id: 'proj-auto' },
    'req-plan-1',
  );
  assert.equal(route.path, '/api/plans/write');
  assert.equal(route.body.project_id, 'proj-auto');

  const defs = toolDefinitions({});
  const browserTool = defs.find((d) => d.name === 'autoskill_browser');
  const step1Rendered = browserTool.output.render({}, {
    ok: true,
    data: { url: 'https://app.test/agents' },
    step_status: {
      project_id: 'proj-demo-local',
      design_cases: 0,
      executed_cases: 0,
      published_cases: 0,
      unverified_writes: 0,
      gate: 'READ_ONLY',
      browser_open: true,
    },
  });
  assert.match(step1Rendered[0].text, /\[步骤状态\] 项目:proj-demo-local \| 暂存:0条 \| 用例库:0条 \| 未入库写操作:0 \| 浏览器:开启/);
  assert.match(step1Rendered[0].text, /report\.build/);
});

function isLosslessDshJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.every((item) => isLosslessDshJson(item));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((k) => typeof k !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, k))) return false;
  return keys.every((k) => isLosslessDshJson(value[k]));
}

test('P0 DSH Lossless JSON & Pure-Text Contract: autoskill_browser returns strictly enumerable JSON and preserves [步骤状态] across detached DSH clone without priming read_image', async () => {
  const stepHeaderPayload = Buffer.from(JSON.stringify({
    project_id: 'proj-dsh-lossless',
    design_cases: 0,
    executed_cases: 0,
    published_cases: 0,
    unverified_writes: 0,
    gate: 'READ_ONLY',
    browser_open: true,
  }), 'utf8').toString('base64url');

  const service = new HostService(
    { origin: 'http://127.0.0.1:8787', workspace: tmpdir() },
    {
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'x-autoskill-step-status': stepHeaderPayload }),
        text: async () => JSON.stringify({ ok: true, data: { url: 'http://127.0.0.1:8787/login' } }),
      }),
    },
  );
  const defs = toolDefinitions(service);
  const browserTool = defs.find((d) => d.name === 'autoskill_browser');
  const dshArgs = { args: ['open', 'http://127.0.0.1:8787/login'] };
  const candidate = await browserTool.execute(dshArgs, {
    agent: { session: { id: 'dsh-lossless-sess' } },
    signal: new AbortController().signal,
  });

  // 1. Must satisfy DSH @deepseek-ai/dsh-util-values snapshotJsonValue (Reflect.ownKeys enumerable-only)
  assert.equal(isLosslessDshJson(candidate), true, 'autoskill_browser output must have zero non-enumerable or symbol keys');
  assert.deepEqual(Reflect.ownKeys(candidate), ['ok', 'data']);

  // 2. Simulate DSH ToolExecutionPipeline: detach + deepFreeze candidate, then call render(exec.arguments, detachedValue)
  const detachedFrozen = Object.freeze(JSON.parse(JSON.stringify(candidate)));
  const renderedInDsh = browserTool.output.render(dshArgs, detachedFrozen);
  assert.match(renderedInDsh[0].text, /\[步骤状态\] 项目:proj-dsh-lossless \| 暂存:0条/);

  // 3. Also support direct unit-test style render({}, candidate) AND double-cloned args+value fallback
  const renderedDirect = browserTool.output.render({}, candidate);
  assert.match(renderedDirect[0].text, /\[步骤状态\] 项目:proj-dsh-lossless/);
  const doubleClonedRender = browserTool.output.render(
    JSON.parse(JSON.stringify(dshArgs)),
    JSON.parse(JSON.stringify(candidate)),
  );
  assert.match(doubleClonedRender[0].text, /\[步骤状态\] 项目:proj-dsh-lossless/);

  // 4. Zero read_image priming in tool definitions or host guidance for non-vision models
  const { bundledSkills } = await import('../plugin/index.mjs');
  const [skill] = await bundledSkills();
  assert.equal(skill.content.includes('read_image'), false, 'skill/hostGuidance must not prime read_image token on non-vision models');
  for (const def of defs) {
    assert.equal(JSON.stringify(def).includes('read_image'), false, `${def.name} schema/description must not prime read_image`);
  }
});

test('Non-@eN Custom Menu Fast-Path: buildDiscoveryScript discovers sibling menu items lacking cursor:pointer and emits click_target="text=..."', () => {
  const scriptFn = discoverPageControls;
  assert.equal(typeof scriptFn, 'function');

  // Build minimal mock DOM replicating: [cursor:pointer "个人空间"] + [non-pointer sibling "项目开发"] + [.el-menu-item "系统设置"]
  const makeRect = (w = 160, h = 44) => ({ left: 10, top: 40, width: w, height: h });
  const itemPersonal = {
    nodeType: 1,
    tagName: 'DIV',
    localName: 'div',
    className: 'nav-entry',
    innerText: '个人空间',
    textContent: '个人空间',
    children: [],
    _cursor: 'pointer',
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => makeRect(),
    querySelector: () => null,
    closest: (sel) => (sel.includes('aside') ? { nodeType: 1 } : null),
  };
  const itemProjectDev = {
    nodeType: 1,
    tagName: 'DIV',
    localName: 'div',
    className: '',
    innerText: '项目开发',
    textContent: '项目开发',
    children: [],
    _cursor: 'default',
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => makeRect(),
    querySelector: () => null,
    closest: (sel) => (sel.includes('aside') ? { nodeType: 1 } : null),
  };
  const itemElMenu = {
    nodeType: 1,
    tagName: 'LI',
    localName: 'li',
    className: 'el-menu-item is-active',
    innerText: '智能体中心',
    textContent: '智能体中心',
    children: [],
    _cursor: 'default',
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => makeRect(),
    querySelector: () => null,
    closest: (sel) => (sel.includes('el-menu') ? { nodeType: 1 } : null),
  };
  const siderBox = {
    nodeType: 1,
    tagName: 'ASIDE',
    localName: 'aside',
    className: 'left-sider',
    innerText: '个人空间 项目开发 智能体中心',
    textContent: '个人空间 项目开发 智能体中心',
    children: [itemPersonal, itemProjectDev, itemElMenu],
    parentElement: null,
    _cursor: 'default',
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => makeRect(220, 600),
    querySelector: () => null,
    closest: () => null,
  };
  itemPersonal.parentElement = siderBox;
  itemProjectDev.parentElement = siderBox;
  itemElMenu.parentElement = siderBox;

  const allNodes = [siderBox, itemPersonal, itemProjectDev, itemElMenu];
  const fakeDoc = {
    URL: 'http://127.0.0.1:8787/chat',
    body: { nodeType: 1, children: [siderBox] },
    defaultView: {
      CSS: { escape: (s) => s },
      getComputedStyle: (el) => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        cursor: el._cursor || 'default',
      }),
    },
    querySelectorAll: (sel) => {
      if (sel === '*') return allNodes;
      if (sel === 'div,span,li,svg,i,a,label,p,img') return [itemPersonal, itemProjectDev, itemElMenu];
      return [];
    },
  };
  fakeDoc.ownerDocument = fakeDoc;
  siderBox.parentElement = fakeDoc.body;

  return discoverPageControls({ evaluate: async (fn) => fn(fakeDoc) }).then((discovered) => {
    const projectDev = discovered.visible_controls.find((c) => c.label === '项目开发');
    assert.ok(projectDev, 'sibling menu item lacking cursor:pointer ("项目开发") must be discovered');
    assert.equal(projectDev.click_target, 'text=项目开发');
    assert.equal(projectDev.source, 'sibling_menu_item');
    const elMenuItem = discovered.visible_controls.find((c) => c.label === '智能体中心');
    assert.ok(elMenuItem, '.el-menu-item without cursor:pointer must be discovered');
    assert.equal(elMenuItem.click_target, 'text=智能体中心');
    assert.ok(discovered.tabs_and_menus.some((m) => m.label === '项目开发' && m.click_target === 'text=项目开发'));
  });
});

import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { chrome } from '../skills/autoskill/app/autoskill/browser-config.mjs';

test('Real Chromium E2E: discoverPageControls captures non-pointer sidebar menu & in-page ant-menu while rejecting form labels, toolbar counts, card prose, group titles, and disabled items', async (t) => {
  const executablePath = chrome();
  assert.ok(executablePath, 'Chromium binary must be available for real E2E discovery test');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { display: flex; margin: 0; font-family: sans-serif; }
    aside.el-aside { width: 200px; padding: 12px; background: #f5f5f5; }
    .sider-list > div { height: 40px; line-height: 40px; padding: 0 12px; }
    .has-pointer { cursor: pointer; }
    main { flex: 1; padding: 16px; }
    .form-item, .toolbar, .card { margin-bottom: 12px; }
    ul.ant-menu-horizontal { display: flex; list-style: none; gap: 16px; padding: 0; }
    li.ant-menu-item, li.el-menu-item { padding: 6px 12px; }
  </style></head><body>
    <aside class="el-aside">
      <div class="sider-list">
        <div class="has-pointer">个人空间</div>
        <div>项目开发</div>
      </div>
      <ul class="el-menu">
        <li class="el-menu-item">智能体中心</li>
        <li class="el-menu-item is-disabled">已禁用菜单</li>
        <li class="el-menu-item-group"><div class="el-menu-item-group__title">分组标题</div></li>
      </ul>
    </aside>
    <main>
      <div class="form-item"><label>用户名</label><input id="u" placeholder="请输入用户名"></div>
      <div class="form-item"><label>密码</label><input id="p" type="password" placeholder="请输入密码"></div>
      <div class="toolbar"><span>共 12 条记录</span><button id="create-btn">新建</button></div>
      <div class="card"><h3>订单详情</h3><p>状态：已支付</p><button id="refund-btn">退款</button></div>
      <div class="settings">
        <ul class="ant-menu ant-menu-horizontal">
          <li class="ant-menu-item">基础信息</li>
          <li class="ant-menu-item">高级配置</li>
        </ul>
      </div>
    </main>
  </body></html>`;

  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(async () => {
    await browser.close().catch(() => { /* ignore close error */ });
    await new Promise((r) => srv.close(r));
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`http://127.0.0.1:${srv.address().port}/admin`);
  const discovered = await discoverPageControls({
    page,
    evaluate: (fn) => page.evaluate(fn, null).catch(() => page.evaluate(`(${fn.toString()})(document)`)),
  });

  const byLabel = new Map(discovered.visible_controls.map((c) => [c.label, c]));

  // 1. Positive: non-pointer sibling "项目开发" and .el-menu-item "智能体中心" in <aside> discovered as global nav
  assert.ok(byLabel.has('项目开发'), 'non-pointer sibling "项目开发" in <aside> must be discovered');
  assert.equal(byLabel.get('项目开发').in_global_nav, true);
  assert.equal(byLabel.get('项目开发').click_target, 'text=项目开发');
  assert.ok(byLabel.has('智能体中心'), '.el-menu-item "智能体中心" must be discovered');
  assert.equal(byLabel.get('智能体中心').in_global_nav, true);

  // 2. Positive: in-page horizontal .ant-menu items inside <main> MUST NOT be tagged as global nav!
  assert.ok(byLabel.has('基础信息') && byLabel.has('高级配置'), 'in-page ant-menu items must be discovered');
  assert.equal(byLabel.get('基础信息').in_global_nav, false, 'in-page .ant-menu must NOT be marked in_global_nav');
  assert.equal(byLabel.get('高级配置').in_global_nav, false, 'in-page .ant-menu must NOT be marked in_global_nav');
  assert.equal(byLabel.get('基础信息').click_target, 'text=基础信息');

  // 3. Negative: zero false positives on form labels, toolbar text, card text, menu-item-group title, or disabled menu item!
  for (const forbidden of ['用户名', '密码', '共 12 条记录', '订单详情', '状态：已支付', '分组标题', '已禁用菜单']) {
    assert.equal(byLabel.has(forbidden), false, `non-interactive "${forbidden}" must NEVER be misclassified as a clickable control`);
  }
});
