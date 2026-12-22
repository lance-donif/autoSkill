import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import { synthesizePlaybooks } from '../../skills/autoskill/app/autoskill/control-playbooks.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as designEngine from '../../skills/autoskill/app/autoskill/design/index.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import { ensureAnalysisFiles, readRequirementRecords } from '../../skills/autoskill/app/autoskill/project-files.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { buildDiscoveryScript, discoverPageControls } from '../../skills/autoskill/app/autoskill/recorder/dom-discover.mts';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';

const execFileAsync = promisify(execFile);
const CHROMIUM_BIN = chrome();
const REPO_ROOT = resolve(import.meta.dirname, '../..');

interface ScenarioKeyInput {
  input?: unknown;
  method?: string;
  partition_key?: string;
  expect_outcome?: string;
  feature_id?: string;
}

interface DiscoveredControl {
  in_global_nav?: boolean;
  [key: string]: unknown;
}

interface DiscoveryPayload {
  visible_controls: DiscoveredControl[];
  file_inputs: DiscoveredControl[];
  dialogs: unknown[];
  [key: string]: unknown;
}

interface PersistedControlConstraints {
  min?: number | string;
  max?: number | string;
  step?: number;
  required?: boolean;
  minlength?: number;
  maxlength?: number;
  accept?: string;
  options?: unknown[];
  [key: string]: unknown;
}

interface PersistedControl {
  control_id: string;
  page_id: string;
  field: string;
  input_type: string;
  control_kind: string;
  role: string;
  label: string;
  in_dialog?: boolean;
  in_global_nav?: boolean;
  source?: string;
  locator: { by: string; value?: string };
  constraints: PersistedControlConstraints;
  constraint_sources: Record<string, string>;
  [key: string]: unknown;
}

interface PersistedPage {
  route_pattern: string;
  metadata?: { state_kind?: string };
  [key: string]: unknown;
}

interface PersistedStateGraph {
  edges: Array<{ action?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

interface PersistedInventory {
  pages: PersistedPage[];
  controls: PersistedControl[];
  [key: string]: unknown;
}

interface PersistedDesignSnapshot {
  inventory: PersistedInventory;
  stateGraph: PersistedStateGraph;
  design: ReturnType<typeof designEngine.generateDeterministicScenarios>;
}

async function withIsolatedWorkspace<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-inv-consistency-'));
  try {
    database.init(root);
    return await paths.withWorkspace(root, () => fn(root));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

function buildItemPageHtml(itemId: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>商品库存配置 #${itemId}</title>
  <style>
    body { font-family: sans-serif; margin: 0; display: flex; }
    nav.global-sider { width: 180px; padding: 12px; background: #f3f4f6; }
    nav.global-sider a { display: block; padding: 6px 8px; margin-bottom: 4px; }
    main { flex: 1; padding: 20px; }
    .field-row { margin-bottom: 12px; display: flex; align-items: center; gap: 8px; }
    dialog[open] { display: block; padding: 16px; border: 1px solid #333; background: #fff; }
  </style>
</head>
<body data-business-state="draft">
  <nav class="global-sider" aria-label="全局导航">
    <a href="/dashboard">工作台首页</a>
    <a href="/orders/1024">订单中心</a>
  </nav>
  <main>
    <h1>商品明细 ${itemId}</h1>
    <div role="tablist" aria-label="详情页签">
      <button type="button" role="tab" aria-selected="true" data-testid="tab-basic">基础库存</button>
      <button type="button" role="tab" aria-selected="false" data-testid="tab-audit">变更记录</button>
    </div>
    <form id="inventory-form">
      <div class="field-row">
        <label for="stock">库存数量</label>
        <input id="stock" name="stock" data-testid="stock-input" type="number" min="0" max="999" step="1" required />
      </div>
      <div class="field-row">
        <label for="item_title">商品名称</label>
        <input id="item_title" name="item_title" type="text" minlength="2" maxlength="32" required />
      </div>
      <div class="field-row">
        <label for="publish_date">上架日期</label>
        <input id="publish_date" name="publish_date" type="date" min="2026-01-01" max="2026-12-31" required />
      </div>
      <div class="field-row">
        <label for="status_mode">发布状态</label>
        <select id="status_mode" name="status_mode">
          <option value="" disabled selected>请选择状态</option>
          <option value="draft">草稿</option>
          <option value="published">已发布</option>
          <option value="archived">已归档</option>
        </select>
      </div>
      <div class="field-row">
        <label for="featured_switch">精选推荐</label>
        <input id="featured_switch" name="featured_switch" type="checkbox" role="switch" required />
      </div>
      <div class="field-row">
        <label for="cover_file">商品主图</label>
        <input id="cover_file" name="cover_file" type="file" accept=".png,.jpg" />
      </div>
      <div class="field-row">
        <button id="open-alert-dlg" type="button" onclick="document.getElementById('alert-dlg').showModal()">配置库存预警</button>
        <button id="publish-btn" type="button">立即发布</button>
      </div>
    </form>

    <dialog id="alert-dlg" aria-label="库存预警设置">
      <h2>库存预警设置</h2>
      <div class="field-row">
        <label for="warn_threshold">预警阈值</label>
        <input id="warn_threshold" name="warn_threshold" type="number" min="0" max="50" step="1" required />
      </div>
      <button id="confirm-warn-btn" type="button">保存预警</button>
    </dialog>
  </main>
</body>
</html>`;
}

function buildFull12ControlMatrixFixture() {
  return [
    {
      feature_id: 'USER.NICKNAME',
      label: '昵称',
      tag: 'input',
      role: 'textbox',
      input_type: 'text',
      selector: '#nickname',
      constraints: { required: true, minlength: 2, maxlength: 10, pattern: '^[A-Za-z0-9_]+$' },
    },
    {
      feature_id: 'ORDER.AMOUNT',
      label: '金额',
      tag: 'input',
      role: 'spinbutton',
      input_type: 'number',
      selector: '#amount',
      constraints: { min: 0.01, max: 'unknown', step: 0.01, required: true },
    },
    {
      feature_id: 'PROMO.PERIOD',
      label: '活动起止日期范围',
      tag: 'input',
      input_type: 'date',
      control_kind: 'date_range',
      selector: '#promo-period',
      constraints: { min: '2026-05-01', max: '2026-05-10', required: true },
    },
    {
      feature_id: 'PRODUCT.STATUS',
      label: '商品状态',
      tag: 'select',
      role: 'combobox',
      selector: '#product-status',
      defaultValue: 'draft',
      constraints: {
        options: [
          { value: 'draft', label: '草稿' },
          { value: 'online', label: '已上架' },
          { value: 'archived', label: '已归档' },
        ],
        required: false,
      },
    },
    {
      feature_id: 'NOTIFY.PUSH_SWITCH',
      label: '消息推送开关',
      tag: 'input',
      role: 'switch',
      input_type: 'checkbox',
      selector: '#push-switch',
      constraints: { required: false },
    },
    {
      feature_id: 'ORDER.SEARCH',
      label: '搜索订单号',
      tag: 'input',
      role: 'searchbox',
      input_type: 'search',
      selector: '#order-search',
      valid_sample: 'ORD-2026-001',
    },
    {
      feature_id: 'ORDER.FILTER_BAR',
      label: '订单筛选',
      control_kind: 'filter',
      selector: '#order-filter-bar',
      filters: [
        { name: 'status', values: ['pending', 'paid'] },
        { name: 'channel', values: ['web', 'app'] },
      ],
    },
    {
      feature_id: 'ORDER.SORT_CREATED',
      label: '创建时间排序',
      role: 'columnheader',
      control_kind: 'sort',
      selector: '#sort-created',
      sortable: true,
      sortField: 'created_at',
    },
    {
      feature_id: 'ORDER.PAGINATION',
      label: '订单列表分页',
      control_kind: 'pagination',
      selector: '#order-pager',
      pageSizeOptions: [10, 20, 50],
      totalPages: 5,
    },
    {
      feature_id: 'AVATAR.UPLOAD',
      label: '头像上传',
      tag: 'input',
      role: 'file',
      input_type: 'file',
      selector: '#avatar-upload',
      constraints: { accept: '.png,.jpg', maxSize: '2MB' },
    },
    {
      feature_id: 'ORDER.LIFECYCLE',
      label: '订单状态机',
      control_kind: 'state_transition',
      selector: '#order-lifecycle',
      initial_state: 'pending',
      states: ['pending', 'paid', 'shipped', 'cancelled'],
      transitions: [
        { from: 'pending', event: 'pay', to: 'paid' },
        { from: 'pending', event: 'cancel', to: 'cancelled' },
        { from: 'paid', event: 'ship', to: 'shipped' },
      ],
      invalid_transitions: [
        { from: 'shipped', event: 'cancel', reason: 'Cannot cancel an order that has already shipped' },
      ],
    },
    {
      feature_id: 'FINANCE.SETTLE',
      label: '结算审批',
      control_kind: 'permission',
      selector: '#finance-settle',
      permissions: {
        allowed_roles: ['finance_admin'],
        readonly_roles: ['auditor'],
        denied_roles: ['guest'],
      },
    },
    {
      feature_id: 'FINANCE.EXPORT',
      label: '导出财务账单',
      control_kind: 'permission',
      selector: '#finance-export',
    },
  ];
}

async function startFixtureServer() {
  const { url: baseUrl, close } = await startHttpServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const itemMatch = /^\/items\/([^/]+)$/.exec(reqUrl.pathname);
    const id = itemMatch?.[1] ?? 'default';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(buildItemPageHtml(id));
  });
  return { baseUrl, close };
}

async function attachDriverForDiscovery(page: Page) {
  const driver = await PlaywrightDriver.attached(page, { timeout_seconds: 5 });
  return {
    driver,
    page,
    async evaluate<R = unknown>(scriptFn: unknown): Promise<R> {
      const [, rootHandle] = await driver._root([]);
      try {
        return (await rootHandle.evaluate(scriptFn as Parameters<typeof rootHandle.evaluate>[0])) as R;
      } finally {
        await rootHandle.dispose();
      }
    },
  };
}

function scenarioSemanticKey(scenario: ScenarioKeyInput): string {
  const inputEntries = scenario.input && typeof scenario.input === 'object'
    ? Object.entries(scenario.input as Record<string, unknown>)
    : [['value', scenario.input]];
  const [field, val] = inputEntries[0] || ['', null];
  return `${field}|${scenario.method}|${scenario.partition_key}|${scenario.expect_outcome}|${JSON.stringify(val)}`;
}

async function readPersistedDesignInFreshProcess(workspaceRoot: string, projectId: string): Promise<PersistedDesignSnapshot> {
  const script = `
    import * as database from './skills/autoskill/app/autoskill/database.mts';
    import * as inventoryMod from './skills/autoskill/app/autoskill/inventory/index.mts';
    import * as designEngine from './skills/autoskill/app/autoskill/design/index.mts';
    const root = process.env.TEST_WORKSPACE_ROOT;
    const projectId = process.env.TEST_PROJECT_ID;
    database.init(root);
    const inventory = inventoryMod.getInventory(projectId, { root });
    const stateGraph = inventoryMod.getStateGraph(projectId, { root });
    const design = designEngine.generateDeterministicScenarios(inventory);
    process.stdout.write(JSON.stringify({ inventory, stateGraph, design }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspaceRoot,
      TEST_WORKSPACE_ROOT: workspaceRoot,
      TEST_PROJECT_ID: projectId,
    },
    encoding: 'utf8',
  });
  return JSON.parse(stdout) as PersistedDesignSnapshot;
}

void describe('Inventory Persistence Fidelity, Constraint Unwrapping, State Dedup & Requirement Path Consistency', { concurrency: true }, () => {
  void it('preserves numeric 0..999 spinbutton across SQLite persistence & process restart with all 11 scenarios and zero file upload pollution', async () => {
    await withIsolatedWorkspace(async (root) => {
      const proj = projects.create('stock-num-demo', 'https://inventory.shop.test', 'ecommerce', null, root);
      const rawNumberControl = {
        tag: 'input',
        role: 'spinbutton',
        input_type: 'number',
        name: 'stock',
        label: '库存数量',
        field: 'stock',
        selector: '#stock',
        constraints: {
          required: true,
          min: 0,
          max: 999,
          step: 1,
        },
      };

      const directDesign = designEngine.generateDeterministicScenarios([rawNumberControl]);
      assert.equal(directDesign.scenarios.length, 11);

      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [rawNumberControl] },
        { url: 'https://inventory.shop.test/products/prod_99', root },
      );

      const restarted = await readPersistedDesignInFreshProcess(root, String(proj.id));
      assert.equal(restarted.inventory.controls.length, 1);
      const hydrated = restarted.inventory.controls[0];
      assert.ok(hydrated);
      assert.equal(hydrated.input_type, 'number');
      assert.equal(hydrated.control_kind, 'number');
      assert.equal(hydrated.role, 'spinbutton');
      assert.equal(hydrated.constraints.min, 0);
      assert.equal(hydrated.constraints.max, 999);
      assert.equal(hydrated.constraints.step, 1);
      assert.equal(hydrated.constraints.required, true);
      assert.equal(hydrated.constraints.accept, undefined);
      assert.equal(Object.hasOwn(hydrated.constraints, 'accept'), false);
      assert.equal(hydrated.constraint_sources.min, 'dom');

      assert.equal(restarted.design.scenarios.length, 11);
      const serialized = JSON.stringify(restarted.design.scenarios);
      for (const forbidden of ['empty.txt', 'sample.png', 'invalid.exe']) {
        assert.equal(serialized.includes(forbidden), false, `unexpected file payload ${forbidden} in numeric scenarios`);
      }

      const directKeys = directDesign.scenarios.map(scenarioSemanticKey).sort();
      const persistedKeys = restarted.design.scenarios.map(scenarioSemanticKey).sort();
      assert.deepEqual(persistedKeys, directKeys);
    });
  });

  void it('aligns all 12 control types 100% with designEngine & control-playbooks across SQLite persistence and process restart', async () => {
    await withIsolatedWorkspace(async (root) => {
      const proj = projects.create('matrix-12-roundtrip', 'https://matrix.shop.test', 'erp', null, root);
      const matrixControls = buildFull12ControlMatrixFixture();
      const directDesign = designEngine.generateDeterministicScenarios(matrixControls);
      const directPlaybooks = synthesizePlaybooks({ controls: matrixControls });

      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: matrixControls },
        { url: 'https://matrix.shop.test/orders/1024', root },
      );
      inventoryMod.recordTransition(
        proj.id,
        { from_page_id: 'PAGE.ORDERS.LIST', to_page_id: 'PAGE.ORDERS.ID', action: 'open_detail', label: '打开详情' },
        { root },
      );

      const restarted = await readPersistedDesignInFreshProcess(root, String(proj.id));
      assert.equal(restarted.inventory.controls.length, matrixControls.length);
      assert.equal(restarted.design.validation.ok, true);
      assert.equal(restarted.design.validation.valid, true);
      assert.equal(restarted.design.scenarios.length, directDesign.scenarios.length);
      assert.equal(restarted.design.summary_hash, directDesign.summary_hash);
      assert.deepEqual(
        restarted.design.notes.map((n) => `${n.feature_id}:${n.bound}`),
        directDesign.notes.map((n) => `${n.feature_id}:${n.bound}`),
      );

      // Verify state-graph hydrated edge compatibility with designEngine.generateDeterministicScenarios
      const withGraph = designEngine.generateDeterministicScenarios({
        ...restarted.inventory,
        state_graph: restarted.stateGraph,
      });
      assert.ok(
        withGraph.scenarios.some(
          (s) => s.feature_id === 'PAGE_FLOW' && s.partition_key === 'valid:PAGE.ORDERS.LIST:open_detail:打开详情:PAGE.ORDERS.ID',
        ),
      );

      // Verify control-playbooks parity on hydrated inventory
      const persistedPlaybooks = synthesizePlaybooks(restarted.inventory);
      assert.deepEqual(
        persistedPlaybooks.map((p) => p.id),
        directPlaybooks.map((p) => p.id),
      );
    });
  });

  void it('strictly distinguishes boolean false vs numeric 0 vs unknown and unwraps wrapped constraints idempotently', () => {
    assert.equal(inventoryMod.unwrapConstraintValue({ value: 0, source: 'dom' }), 0);
    assert.equal(inventoryMod.unwrapConstraintValue({ value: false, source: 'dom' }), false);
    assert.equal(inventoryMod.unwrapConstraintValue({ value: 'unknown', source: 'dom' }), undefined);
    assert.equal(inventoryMod.unwrapConstraintValue({ value: '', source: 'dom' }), undefined);

    const normalized = inventoryMod.normalizeConstraints({
      required: 0,
      disabled: false,
      min: 0,
      maxlength: false,
      maxSize: '2MB',
      accept: 'unknown',
      type: 'file',
    }, 'dom');

    assert.equal(normalized.required?.value, 'unknown');
    assert.equal(normalized.disabled?.value, false);
    assert.equal(normalized.min?.value, 0);
    assert.equal(normalized.maxlength?.value, 'unknown');
    assert.equal(normalized.maxSize?.value, '2MB');

    const unwrapped = inventoryMod.unwrapConstraints(normalized, { inputType: 'number' });
    assert.deepEqual(unwrapped, {
      type: 'file',
      disabled: false,
      min: 0,
      maxSize: '2MB',
    });

    const extractedOnce = inventoryMod.extractControlConstraints({
      input_type: 'number',
      role: 'spinbutton',
      constraints: { required: false, min: 0, max: 100, accept: '.png' },
    }, 'dom');
    const extractedTwice = inventoryMod.extractControlConstraints({
      input_type: 'number',
      role: 'spinbutton',
      constraints: extractedOnce,
    }, 'dom');
    assert.deepEqual(extractedTwice, extractedOnce);
    assert.equal(extractedTwice.accept?.value, 'unknown');
    assert.equal(inventoryMod.unwrapConstraints(extractedTwice).required, false);
    assert.equal(inventoryMod.unwrapConstraints(extractedTwice).min, 0);
  });

  void it('runs real headless Chromium E2E: HTML -> dom-discover -> SQLite -> process restart -> getInventory -> generateDeterministicScenarios', { skip: !CHROMIUM_BIN && 'Chromium required' }, async () => {
    await withIsolatedWorkspace(async (root) => {
      const fixture = await startFixtureServer();
      const browser = await chromium.launch({
        executablePath: CHROMIUM_BIN || undefined,
        headless: true,
        args: [...QUIET_CHROME_ARGS],
      });

      try {
        const proj = projects.create('e2e-fidelity', fixture.baseUrl, 'ecommerce', null, root);
        const projId = String(proj.id);
        const page = await browser.newPage();
        const attached = await attachDriverForDiscovery(page);

        // 1. Discover base page /items/123 (dialog closed)
        const url123 = `${fixture.baseUrl}/items/123`;
        await page.goto(toBrowserLoopbackUrl(url123), { waitUntil: 'domcontentloaded' });
        const discBase123 = (await discoverPageControls(attached)) as DiscoveryPayload;
        const serializedEvalJson = await page.evaluate((srcFn) => {
          const fn = new Function(`return (${srcFn})(document);`) as () => unknown;
          return JSON.stringify(fn());
        }, buildDiscoveryScript().toString());
        const serializedResult = JSON.parse(serializedEvalJson) as DiscoveryPayload;
        assert.equal(serializedResult.visible_controls.length, discBase123.visible_controls.length);
        inventoryMod.ingestDiscovery(projId, discBase123, { url: url123, root });

        // 2. Open modal dialog on /items/123 and discover dialog overlay controls
        await page.click('#open-alert-dlg');
        const discDialog123 = (await discoverPageControls(attached)) as DiscoveryPayload;
        assert.equal(discDialog123.dialogs.length, 1);
        inventoryMod.ingestDiscovery(projId, discDialog123, { url: url123, root });

        // 3. Navigate to dynamic sibling /items/456 and re-ingest (must deduplicate into /items/:id)
        const url456 = `${fixture.baseUrl}/items/456`;
        await page.goto(toBrowserLoopbackUrl(url456), { waitUntil: 'domcontentloaded' });
        const discBase456 = (await discoverPageControls(attached)) as DiscoveryPayload;
        inventoryMod.ingestDiscovery(projId, discBase456, { url: url456, root });

        // Collect unique raw business controls directly from Playwright discovery before persistence
        const directBusinessControls = inventoryMod.deduplicateControls([
          ...discBase123.visible_controls,
          ...discBase123.file_inputs,
          ...discDialog123.visible_controls,
          ...discDialog123.file_inputs,
        ].filter((c) => !c.in_global_nav));
        const directDesign = designEngine.generateDeterministicScenarios(directBusinessControls);

        // 4. Simulate full process restart reading from SQLite on disk
        const restarted = await readPersistedDesignInFreshProcess(root, projId);
        const { inventory, stateGraph, design: persistedDesign } = restarted;

        // Dynamic routes /items/123 and /items/456 normalized to /items/:id (1 base page + 1 dialog state page)
        assert.equal(inventory.pages.length, 2);
        assert.ok(inventory.pages.every((p) => p.route_pattern === '/items/:id'));
        assert.ok(inventory.pages.some((p) => p.metadata?.state_kind === 'dialog'));
        assert.ok(stateGraph.edges.some((e) => e.action === 'open_dialog'));

        // Verify unified control schema & fidelity on each control type
        const byField = new Map(inventory.controls.filter((c) => !c.in_global_nav).map((c) => [c.field, c]));
        const stockCtrl = byField.get('stock');
        assert.ok(stockCtrl);
        assert.equal(stockCtrl.input_type, 'number');
        assert.equal(stockCtrl.control_kind, 'number');
        assert.equal(stockCtrl.role, 'spinbutton');
        assert.equal(stockCtrl.label, '库存数量');
        assert.equal(stockCtrl.locator.by, 'testid');
        assert.equal(stockCtrl.constraints.min, 0);
        assert.equal(stockCtrl.constraints.max, 999);
        assert.equal(stockCtrl.constraints.accept, undefined);

        const titleCtrl = byField.get('item_title');
        assert.equal(titleCtrl?.input_type, 'text');
        assert.equal(titleCtrl?.control_kind, 'textbox');
        assert.equal(titleCtrl?.constraints.minlength, 2);
        assert.equal(titleCtrl?.constraints.maxlength, 32);

        const dateCtrl = byField.get('publish_date');
        assert.equal(dateCtrl?.input_type, 'date');
        assert.equal(dateCtrl?.control_kind, 'date');
        assert.equal(dateCtrl?.constraints.min, '2026-01-01');
        assert.equal(dateCtrl?.constraints.max, '2026-12-31');

        const selectCtrl = byField.get('status_mode');
        assert.equal(selectCtrl?.input_type, 'select');
        assert.equal(selectCtrl?.control_kind, 'enum');
        assert.equal(selectCtrl?.constraints.options?.length, 3);

        const switchCtrl = byField.get('featured_switch');
        assert.equal(switchCtrl?.input_type, 'checkbox');
        assert.equal(switchCtrl?.control_kind, 'switch');
        assert.equal(switchCtrl?.role, 'switch');

        const fileCtrl = byField.get('cover_file');
        assert.equal(fileCtrl?.input_type, 'file');
        assert.equal(fileCtrl?.control_kind, 'file');
        assert.equal(fileCtrl?.constraints.accept, '.png,.jpg');

        const dlgCtrl = byField.get('warn_threshold');
        assert.equal(dlgCtrl?.in_dialog, true);
        assert.equal(dlgCtrl?.input_type, 'number');
        assert.equal(dlgCtrl?.control_kind, 'number');
        assert.equal(dlgCtrl?.constraints.min, 0);
        assert.equal(dlgCtrl?.constraints.max, 50);

        const publishBtn = byField.get('publish-btn');
        assert.equal(publishBtn?.control_kind, 'state_action');

        // 5. Verify exact 1-to-1 scenario generation parity before and after SQLite persistence + restart
        const directKeys = directDesign.scenarios.map(scenarioSemanticKey).sort();
        const persistedKeys = persistedDesign.scenarios.map(scenarioSemanticKey).sort();
        assert.equal(persistedDesign.scenarios.length, directDesign.scenarios.length);
        assert.deepEqual(persistedKeys, directKeys);

        // Verify numeric controls have zero file-upload scenarios while cover_file DOES have file-upload scenarios
        const stockScenarios = persistedDesign.scenarios.filter((s) => Object.hasOwn(s.input || {}, 'stock'));
        assert.equal(stockScenarios.length, 11);
        assert.equal(JSON.stringify(stockScenarios).includes('empty.txt'), false);
        const fileScenarios = persistedDesign.scenarios.filter((s) => Object.hasOwn(s.input || {}, 'cover_file'));
        assert.ok(fileScenarios.length >= 3);
        assert.equal(JSON.stringify(fileScenarios).includes('sample.png'), true);
      } finally {
        await browser.close();
        await fixture.close();
      }
    });
  });

  void it('normalizes dynamic routes (/orders/1024, /products/prod_99, UUID), isolates tabs & business states, enforces source priority, diffs revisions, and rejects invalid inputs', async () => {
    assert.equal(inventoryMod.normalizeRoutePattern('https://admin.shop.test/orders/1024?from=list'), '/orders/:id');
    assert.equal(inventoryMod.normalizeRoutePattern('https://admin.shop.test/products/prod_99'), '/products/:id');
    assert.equal(
      inventoryMod.normalizeRoutePattern('https://admin.shop.test/orders/550e8400-e29b-41d4-a716-446655440000'),
      '/orders/:id',
    );

    await withIsolatedWorkspace((root) => {
      const proj = projects.create('state-priority-demo', 'https://admin.shop.test', 'erp', null, root);

      // Distinct business states & active tabs on dynamic route /orders/:id
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'button', role: 'button', field: 'publish_order', label: '发布订单', selector: '#pub' }] },
        { url: 'https://admin.shop.test/orders/1024', activeTab: '基本信息', businessState: '草稿', root },
      );
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'button', role: 'button', field: 'archive_order', label: '下架归档', selector: '#arch' }] },
        { url: 'https://admin.shop.test/orders/2048', activeTab: '基本信息', businessState: '已发布', root },
      );
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'button', role: 'button', field: 'create_first', label: '新建订单', selector: '#empty-cta' }] },
        { url: 'https://admin.shop.test/orders', businessState: '空态', root },
      );

      const pages = inventoryMod.listPages(proj.id, { root });
      assert.equal(pages.length, 3);

      // Priority merging: requirement > source > dom > observed
      const qtySelector = '#order-qty';
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: '数量', selector: qtySelector, constraints: { min: 1, max: 5000 } }] },
        { url: 'https://admin.shop.test/orders/1024', source: 'observed', root },
      );
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: '数量', selector: qtySelector, constraints: { min: 1, max: 999, step: 1 } }] },
        { url: 'https://admin.shop.test/orders/1024', source: 'dom', root },
      );
      const rev1 = inventoryMod.createRevision(proj.id, { root, source: 'dom' });
      assert.equal(rev1.summary.has_changes, true);

      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: '数量', selector: qtySelector, constraints: { max: 200 } }] },
        { url: 'https://admin.shop.test/orders/1024', source: 'requirement', root },
      );
      // Subsequent lower-priority DOM/observed scans must NOT overwrite requirement max=200
      inventoryMod.ingestDiscovery(
        proj.id,
        { visible_controls: [{ tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: '数量', selector: qtySelector, constraints: { max: 999 } }] },
        { url: 'https://admin.shop.test/orders/2048', source: 'dom', root },
      );

      const qtyCtrl = inventoryMod.listControls(proj.id, { root }).find((c) => c.field === 'qty');
      assert.ok(qtyCtrl);
      const qtyConstraints = qtyCtrl.constraints as Record<string, unknown>;
      const qtySources = qtyCtrl.constraint_sources as Record<string, unknown>;
      assert.equal(qtyConstraints.max, 200);
      assert.equal(qtySources.max, 'requirement');
      assert.equal(qtyConstraints.step, 1);
      assert.equal(qtySources.step, 'dom');
      assert.equal(qtyCtrl.source, 'requirement');

      // Incremental removal & revision diffing
      const pubCtrl = inventoryMod.listControls(proj.id, { root }).find((c) => c.field === 'publish_order');
      assert.ok(pubCtrl);
      assert.equal(inventoryMod.deleteAsset(proj.id, 'control', pubCtrl.control_id, { root }), true);
      const rev2 = inventoryMod.createRevision(proj.id, { root, source: 'requirement' });
      assert.deepEqual(rev2.diff.controls.modified, [qtyCtrl.control_id]);
      assert.deepEqual(rev2.diff.controls.removed, [pubCtrl.control_id]);

      // Structured errors on invalid inputs (zero silent error swallowing)
      assert.throws(() => inventoryMod.ingestDiscovery('', {}, { root }), { name: 'InventoryError', code: 'INVALID_PROJECT_ID' });
      assert.throws(() => inventoryMod.ingestDiscovery(proj.id, null as unknown as Record<string, unknown>, { root }), { name: 'InventoryError', code: 'INVALID_DISCOVERY_PAYLOAD' });
      assert.throws(
        () => inventoryMod.ingestDiscovery(proj.id, { visible_controls: 'invalid' }, { root }),
        { name: 'InventoryError', code: 'INVALID_DISCOVERY_BUCKET' },
      );
      assert.throws(
        () => inventoryMod.ingestDiscovery(proj.id, { visible_controls: [{ label: 'bad', constraints: ['not-an-object'] }] }, { root }),
        { name: 'InventoryError', code: 'INVALID_CONSTRAINTS' },
      );
      assert.throws(
        () => inventoryMod.upsertAsset(proj.id, 'control', { page_id: 'PAGE.ORDERS.ID' }, { root }),
        { name: 'InventoryError', code: 'INVALID_CONTROL_RECORD' },
      );
    });
  });

  void it('resolves projectId in readRequirementRecords / ensureAnalysisFiles without polluting CWD and updates SKILL.md CLI guidance', async () => {
    await withIsolatedWorkspace((root) => {
      const proj = projects.create('req-path-shop', 'https://req.shop.test', 'ecommerce', null, root);
      const projId = String(proj.id);
      const cwdLeakPath = join(process.cwd(), projId);
      rmSync(cwdLeakPath, { recursive: true, force: true });

      const resolvedFolder = ensureAnalysisFiles(projId, root);
      assert.equal(resolvedFolder, join(root, 'projects', projId));

      const expectedReqs = [
        { id: 'REQ-STOCK-01', module: '商品库存', title: '库存数量范围 0~999 且必填', source: 'prd' },
      ];
      writeFileSync(join(resolvedFolder, 'analysis', 'requirements.json'), `${JSON.stringify(expectedReqs, null, 2)}\n`, 'utf8');

      // Both (projectId, root) and single-arg (projectId) inside withWorkspace must resolve accurately
      assert.deepEqual(readRequirementRecords(projId, root), expectedReqs);
      assert.deepEqual(readRequirementRecords(projId), expectedReqs);
      assert.equal(existsSync(cwdLeakPath), false, 'must never create ./<projectId> directory in process.cwd()');

      // Non-existent project ID must return [] without creating directories
      assert.deepEqual(readRequirementRecords('nonexistent-proj-id', root), []);
      assert.equal(existsSync(join(root, 'projects', 'nonexistent-proj-id')), false);

      // Generated SKILL.md must use design-first record start --plan and record stop --wait
      const skillContent = readFileSync(join(resolvedFolder, 'SKILL.md'), 'utf8');
      assert.match(skillContent, new RegExp(`autoskill record start ${projId} --plan <用例编号>`));
      assert.match(skillContent, /autoskill record stop --wait/);
      assert.equal(skillContent.includes('--design'), false);
    });
  });
});

void it('inventory.scan ingests page batches atomically and keeps each control on its own page', async () => {
  await withIsolatedWorkspace((root) => {
    const id = 'batch-pages';
    projects.createProject('Batch', 'https://example.test', '', id, root);
    const pages = ['first', 'second'].map((name) => ({
      url: 'https://example.test/' + name, module: name,
      visible_controls: [{ role: 'button', selector: '#apply', label: 'Apply', feature_id: name }],
    }));
    const scan = () => inventoryMod.ingestDiscovery(id, { pages }, { root });
    assert.deepEqual(scan().counts, { pages: 2, features: 2, controls: 2 });
    assert.equal(new Set(scan().controls.map(c => c.page_id)).size, 2);
    assert.throws(() => inventoryMod.ingestDiscovery(id, {
      pages: [{ url: 'https://example.test/third' }, { url: 'https://example.test/fourth', visible_controls: 'bad' }],
    }, { root }));
    assert.equal(inventoryMod.getInventory(id, { root }).pages.length, 2);
  });
});
