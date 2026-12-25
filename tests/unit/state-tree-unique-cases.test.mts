import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import {
  POSITIVE_UI_LOGIN_KEY,
  computeCaseKey,
  hasRuntimeBatchTitleSuffix,
  isPositiveLoginFlow,
  stripRuntimeBatchTitleSuffix,
} from '../../skills/autoskill/app/autoskill/case-key.mts';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import { ExplorationFrontier } from '../../skills/autoskill/app/autoskill/exploration/frontier.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { runCase } from '../../skills/autoskill/app/autoskill/replay/ui.mts';
import type { UiDriver, UiLocator } from '../../skills/autoskill/app/autoskill/replay/ui-locator.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';

function makeTempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeUiCase(
  id: string,
  title: string,
  opts: {
    start_url?: string;
    actions?: Array<Record<string, unknown>>;
    assertions?: Array<Record<string, unknown>>;
    anchor_node_id?: string;
    case_key?: string;
    lifecycle?: string;
    depends_on?: string[];
  } = {},
) {
  const c = builder.ui_case(
    id,
    title,
    {
      start_url: opts.start_url ?? '/admin/goods/lists.html',
      actions: opts.actions ?? [{ action: 'click', locators: [{ by: 'text', value: '上架' }] }],
      assertions: opts.assertions ?? [{ assertion: 'contains', locators: [{ by: 'css', value: '.toast' }], expected: '成功' }],
    },
    { module: '商品管理', depends_on: opts.depends_on ?? [] },
  ) as Record<string, unknown> & { lifecycle: string; extensions: Record<string, unknown> };
  if (opts.lifecycle) c.lifecycle = opts.lifecycle;
  if (opts.anchor_node_id) c.extensions.anchor_node_id = opts.anchor_node_id;
  if (opts.case_key) c.extensions.case_key = opts.case_key;
  return c;
}

void describe('State tree & unique case_key invariants', () => {
  void it('upgrades legacy SQLite DB without losing rows and enforces cases_unique_key with DUPLICATE_CASE_KEY', () => {
    const root = makeTempRoot('autoskill-legacy-migrate-');
    try {
      const dbFile = database.databasePath(root);
      mkdirSync(join(root, '.local'), { recursive: true });
      const legacy = new DatabaseSync(dbFile);
      legacy.exec(`
        PRAGMA user_version = 3;
        CREATE TABLE state_revision (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL DEFAULT 0);
        INSERT INTO state_revision(id, revision) VALUES(1, 0);
        CREATE TABLE schema_meta (id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL DEFAULT '', table_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', base_url TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE project_documents (project_id TEXT PRIMARY KEY, metadata TEXT NOT NULL, config TEXT NOT NULL, auth TEXT NOT NULL);
        CREATE TABLE cases (project_id TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, module TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'P1', category TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1, lifecycle TEXT NOT NULL DEFAULT 'active', replayable INTEGER NOT NULL DEFAULT 0, depends_on TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, archived_at TEXT, PRIMARY KEY (project_id, case_id)) WITHOUT ROWID;
        CREATE TABLE case_definitions (project_id TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(project_id,case_id));
        CREATE TABLE inventory_pages (project_id TEXT NOT NULL, page_id TEXT NOT NULL, route_pattern TEXT NOT NULL, sample_url TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', module TEXT NOT NULL DEFAULT '', state_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'discovered', first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (project_id, page_id));
        INSERT INTO projects VALUES ('legacy-app', 'Legacy App', '', 'https://shop.example.test', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00');
        INSERT INTO project_documents VALUES ('legacy-app', '{"name":"Legacy App"}', '{"base_url":"https://shop.example.test"}', '{}');
        INSERT INTO cases VALUES ('legacy-app', 'TC-UI-001', 'ui', '旧版登录', '登录', 'P0', '', 1, 'active', 1, '[]', '2026-01-01T00:00:00+00:00', NULL);
        INSERT INTO inventory_pages VALUES ('legacy-app', 'PAGE_OLD', '/admin', 'https://shop.example.test/admin', '旧后台', 'admin', 'h1', 'discovered', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00', '{}');
      `);
      legacy.close();

      // Must upgrade seamlessly without throwing "no such column: case_key"
      database.init(root);
      const migratedCase = database.one('SELECT case_id, anchor_node_id, case_key FROM cases WHERE project_id=? AND case_id=?', ['legacy-app', 'TC-UI-001'], root);
      assert.equal(migratedCase?.case_id, 'TC-UI-001');
      assert.equal(migratedCase?.anchor_node_id, '');
      assert.equal(migratedCase?.case_key, null);

      const migratedPage = database.one('SELECT page_id, node_kind, parent_page_id, entry_actions_json FROM inventory_pages WHERE project_id=? AND page_id=?', ['legacy-app', 'PAGE_OLD'], root);
      assert.equal(migratedPage?.node_kind, 'page');
      assert.equal(migratedPage?.parent_page_id, '');
      assert.equal(migratedPage?.entry_actions_json, '[]');

      // Duplicate active case_key must throw DUPLICATE_CASE_KEY
      const pid = 'dup-db-check';
      projects.create('Dup DB Check', 'https://shop.example.test', '电商', pid, root);
      const c1 = makeUiCase('TC-UI-001', '管理员登录', { start_url: '/login', case_key: POSITIVE_UI_LOGIN_KEY });
      const c2 = makeUiCase('TC-UI-002', '管理员登录副本', { start_url: '/login', case_key: POSITIVE_UI_LOGIN_KEY });
      const cNeg = makeUiCase('TC-UI-003', '密码为空登录拦截', { start_url: '/login', case_key: 'auth:ui_login:negative:empty_password' });
      const cArchived = makeUiCase('TC-UI-004', '旧归档登录', { start_url: '/login', case_key: POSITIVE_UI_LOGIN_KEY, lifecycle: 'archived' });

      assert.throws(
        () => projects.saveCases(pid, [c1, c2] as unknown as Parameters<typeof projects.saveCases>[1], { root }),
        (err: unknown) => {
          const coded = err as { code?: string; existing_case_id?: string };
          assert.equal(coded.code, 'DUPLICATE_CASE_KEY');
          assert.equal(coded.existing_case_id, 'TC-UI-001');
          return true;
        },
      );

      // Positive login + negative login + archived copy with same key all coexist cleanly
      projects.saveCases(pid, [c1, cNeg, cArchived] as unknown as Parameters<typeof projects.saveCases>[1], { root });
      const activeCount = database.one("SELECT COUNT(*) AS n FROM cases WHERE project_id=? AND archived_at IS NULL", [pid], root);
      assert.equal(Number(activeCount?.n), 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('persists shared state-tree nodes, blocks parent cycles, reuses identical state hashes, and collapses pagination in frontier', () => {
    const root = makeTempRoot('autoskill-state-tree-');
    try {
      const pid = 'tree-demo';
      projects.create('Tree Demo', 'https://shop.example.test', '电商', pid, root);

      const entry = inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'node_entry',
        route_pattern: '/admin',
        title: '后台入口',
        node_kind: 'entry',
        entry_actions: [{ action: 'goto', locator: '/admin', display_name: '打开后台首页', url: 'https://shop.example.test/admin' }],
      }, { root }) as Record<string, unknown>;
      assert.equal(entry.node_kind, 'entry');

      const goodsPage = inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'node_goods',
        route_pattern: '/admin/goods/lists.html',
        title: '商品列表',
        node_kind: 'page',
        parent_page_id: 'node_entry',
        state_hash: 'hash_goods_list',
        entry_actions: [{ action: 'click', locator: 'text=商品管理', display_name: '商品管理' }],
      }, { root }) as Record<string, unknown>;
      assert.equal(goodsPage.parent_page_id, 'node_entry');

      const tabWarehouse = inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'node_tab_warehouse',
        route_pattern: '/admin/goods/lists.html',
        title: '仓库中商品',
        node_kind: 'tab',
        parent_page_id: 'node_goods',
        entry_actions: [{ action: 'click', locator: '[role="tab"]:has-text("仓库中商品")', display_name: '仓库中商品' }],
      }, { root }) as Record<string, unknown>;
      assert.equal(tabWarehouse.node_kind, 'tab');

      // Cycle detection: node_entry -> node_tab_warehouse must be rejected
      assert.throws(
        () => inventoryMod.upsertAsset(pid, 'page', {
          page_id: 'node_entry',
          route_pattern: '/admin',
          parent_page_id: 'node_tab_warehouse',
        }, { root }),
        (err: unknown) => (err as { code?: string }).code === 'STATE_TREE_CYCLE',
      );

      // Same (route_pattern, node_kind, state_hash) reuses node_goods without duplicating
      const reused = inventoryMod.upsertAsset(pid, 'page', {
        route_pattern: '/admin/goods/lists.html',
        node_kind: 'page',
        state_hash: 'hash_goods_list',
        title: '商品列表(第2页)',
      }, { root }) as Record<string, unknown>;
      assert.equal(reused.page_id, 'node_goods');

      // Frontier collapses ?page=1,2,3 when collapsePagination:true and distinguishes same-URL (parentFingerprint, trigger) states
      const frontier = new ExplorationFrontier({
        origin: 'https://shop.example.test',
        collapsePagination: true,
        maxDepth: 3,
      });
      assert.equal(frontier.enqueue({ url: 'https://shop.example.test/admin/goods?page=1', depth: 0 }).accepted, true);
      assert.equal(frontier.enqueue({ url: 'https://shop.example.test/admin/goods?page=2', depth: 1 }).accepted, false);
      assert.equal(frontier.enqueue({ url: 'https://shop.example.test/admin/goods?page=3', depth: 1 }).accepted, false);

      // Same URL with different (parentFingerprint, trigger) accepted for Tab/Modal states
      assert.equal(frontier.enqueue({
        url: 'https://shop.example.test/admin/goods',
        depth: 1,
        parentFingerprint: 'fp-root',
        trigger: { selector: '[role="tab"][data-id="warehouse"]', label: '仓库中商品' },
      }).accepted, true);
      assert.equal(frontier.enqueue({
        url: 'https://shop.example.test/admin/goods',
        depth: 1,
        parentFingerprint: 'fp-root',
        trigger: { selector: '[role="tab"][data-id="selling"]', label: '销售中商品' },
      }).accepted, true);
      assert.equal(frontier.enqueue({
        url: 'https://shop.example.test/admin/goods',
        depth: 2,
        parentFingerprint: 'fp-warehouse',
        trigger: { selector: '[role="tab"][data-id="selling"]', label: '销售中商品' },
      }).accepted, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('enforces singleton positive login across all submit paths, preserves negative login, and rejects batch-date suffixes', async () => {
    const root = makeTempRoot('autoskill-submit-unique-');
    try {
      const pid = 'shop-unique';
      projects.create('Shop Unique', 'https://shop.example.test', '电商', pid, root);
      testingMod.freezeDesignPlan(
        pid,
        {
          features: [{ feature_id: 'F-GOODS', module: '商品管理', name: '商品上下架' }],
          cases: [
            { case_id: 'TC-UI-001', feature_id: 'F-GOODS', scenario_id: 'S-LOGIN', module: '登录', title: '管理员登录' },
            { case_id: 'TC-UI-011', feature_id: 'F-GOODS', scenario_id: 'S-LOGIN-NEG', module: '登录', title: '登录密码为空拦截' },
            { case_id: 'TC-UI-048', feature_id: 'F-GOODS', scenario_id: 'S-SHELVE', module: '商品管理', title: '仓库中商品上架' },
            { case_id: 'TC-UI-049', feature_id: 'F-GOODS', scenario_id: 'S-UNSHELVE', module: '商品管理', title: '销售中商品下架' },
            { case_id: 'TC-UI-050', feature_id: 'F-GOODS', scenario_id: 'S-EXPORT', module: '订单管理', title: '订单列表导出' },
          ],
        },
        { taskId: 'default', session: 'default', root },
      );

      // Pure helper sanity checks
      assert.equal(hasRuntimeBatchTitleSuffix('管理员登录(冒烟20261217)'), true);
      assert.equal(stripRuntimeBatchTitleSuffix('管理员登录(冒烟20261217)'), '管理员登录');
      assert.equal(hasRuntimeBatchTitleSuffix('商品上架'), false);

      // Seed published TC-UI-002 positive login case (even without stored case_key — legacy project simulation!)
      const legacyLogin = makeUiCase('TC-UI-002', '管理员登录', {
        start_url: '/admin/login',
        actions: [
          { action: 'fill', locators: [{ by: 'label', value: '账号' }], value: 'demo_admin' },
          { action: 'fill', locators: [{ by: 'label', value: '密码' }], value: 'mock-pass-01' },
          { action: 'click', locators: [{ by: 'text', value: '登录' }] },
        ],
        assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
      });
      projects.saveCases(pid, [legacyLogin] as unknown as Parameters<typeof projects.saveCases>[1], { root });
      projects.setAuth(pid, { ui_case: 'TC-UI-002' }, root);

      // 1) Identical login submitted WITHOUT as_login and WITH "(冒烟20261217)" suffix (TC-UI-010 reproduction) -> reused TC-UI-002!
      const tc010 = await caseSubmission.submit(pid, {
        kind: 'ui',
        title: '管理员登录(冒烟20261217)',
        start_url: '/admin/login',
        actions: [
          { action: 'fill', target: 'label=账号', value: 'demo_admin' },
          { action: 'fill', target: 'label=密码', value: 'mock-pass-01' },
          { action: 'click', target: 'text=登录' },
        ],
        assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
        preconditions: '已有可用测试账号',
        steps: ['输入账号密码后点击登录'],
        expected: ['进入管理后台'],
      }, { deferVerify: true, root });
      assert.equal(tc010.status, 'reused');
      assert.equal(tc010.reused, true);
      assert.equal(tc010.reused_login, true);
      assert.equal(tc010.case_id, 'TC-UI-002');

      // 2) Modified positive login WITHOUT as_login (TC-UI-014 reproduction: extra close-modal click) -> blocked with DUPLICATE_CASE_KEY!
      await assert.rejects(
        () => caseSubmission.submit(pid, {
          kind: 'ui',
          title: '管理员登录并关闭登录后提示',
          start_url: '/admin/login',
          actions: [
            { action: 'fill', target: 'label=账号', value: 'demo_admin' },
            { action: 'fill', target: 'label=密码', value: 'mock-pass-01' },
            { action: 'click', target: 'text=登录' },
            { action: 'click', target: 'text=关闭提示' },
          ],
          assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
          preconditions: '已有可用测试账号',
          steps: ['输入账号密码登录后关闭提示弹窗'],
          expected: ['成功进入管理后台'],
        }, { deferVerify: true, root }),
        (err: unknown) => {
          const coded = err as { code?: string; existing_case_id?: string; case_key?: string };
          assert.equal(coded.code, 'DUPLICATE_CASE_KEY');
          assert.equal(coded.existing_case_id, 'TC-UI-002');
          assert.equal(coded.case_key, POSITIVE_UI_LOGIN_KEY);
          return true;
        },
      );

      // 3) Same TC-UI-014 with upsert:true -> upgrades TC-UI-002 in place (no TC-UI-003 allocated!)
      const tc014Upsert = await caseSubmission.submit(pid, {
        kind: 'ui',
        title: '管理员登录',
        upsert: true,
        start_url: '/admin/login',
        actions: [
          { action: 'fill', target: 'label=账号', value: 'demo_admin' },
          { action: 'fill', target: 'label=密码', value: 'mock-pass-01' },
          { action: 'click', target: 'text=登录' },
          { action: 'click', target: 'text=关闭提示' },
        ],
        assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
        preconditions: '已有可用测试账号',
        steps: ['输入账号密码登录后关闭提示弹窗'],
        expected: ['成功进入管理后台'],
      }, { deferVerify: true, root });
      assert.equal(tc014Upsert.case_id, 'TC-UI-002');
      assert.equal(tc014Upsert.action, 'update');

      // 4) Negative login case (TC-UI-011: empty password) MUST NOT collide with positive login!
      const tc011Payload = {
        kind: 'ui',
        no_login: true,
        case_id: 'TC-UI-011',
        module: '登录',
        title: '登录-密码为空被拦截',
        start_url: '/admin/login',
        actions: [
          { action: 'fill', target: 'label=账号', value: 'demo_admin' },
          { action: 'click', target: 'text=登录' },
        ],
        assertions: [{ assertion: 'contains', target: 'css=.error-msg', expected: '请输入密码' }],
        preconditions: '处于登录页面',
        steps: ['仅输入账号，密码留空，点击登录'],
        expected: ['提示请输入密码并停留在登录页'],
      };
      assert.equal(isPositiveLoginFlow(tc011Payload), false);
      assert.ok(computeCaseKey(tc011Payload).startsWith('auth:ui_login:negative:'));
      const tc011 = await caseSubmission.submit(pid, tc011Payload, { deferVerify: true, root });
      assert.equal(tc011.status, 'staged');
      assert.notEqual(tc011.case_id, 'TC-UI-002');

      // 5) Distinct business cases on same route ("上架" vs "下架") must NOT false-collide!
      const shelve = await caseSubmission.submit(pid, {
        kind: 'ui',
        case_id: 'TC-UI-048',
        module: '商品管理',
        title: '仓库中商品上架',
        start_url: '/admin/goods/lists.html',
        actions: [{ action: 'click', target: 'text=上架' }],
        assertions: [{ assertion: 'contains', target: 'css=.toast', expected: '上架成功' }],
        preconditions: '已登录系统并存在仓库中商品',
        steps: ['在商品列表点击上架'],
        expected: ['提示上架成功'],
      }, { deferVerify: true, root });
      const unshelve = await caseSubmission.submit(pid, {
        kind: 'ui',
        case_id: 'TC-UI-049',
        module: '商品管理',
        title: '销售中商品下架',
        start_url: '/admin/goods/lists.html',
        actions: [{ action: 'click', target: 'text=下架' }],
        assertions: [{ assertion: 'contains', target: 'css=.toast', expected: '下架成功' }],
        preconditions: '已登录系统并存在销售中商品',
        steps: ['在商品列表点击下架'],
        expected: ['提示下架成功'],
      }, { deferVerify: true, root });
      assert.notEqual(shelve.case_id, unshelve.case_id);

      // 5b) Batch submit carrying identical login reuses TC-UI-002 and only stages non-reused items
      const batchReuse = await caseSubmission.submit(pid, [
        {
          kind: 'ui',
          as_login: true,
          title: '管理员登录',
          start_url: '/admin/login',
          actions: [
            { action: 'fill', target: 'label=账号', value: 'demo_admin' },
            { action: 'fill', target: 'label=密码', value: 'mock-pass-01' },
            { action: 'click', target: 'text=登录' },
          ],
          assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
          preconditions: '已有可用测试账号',
          steps: ['输入账号密码后点击登录'],
          expected: ['进入管理后台'],
        },
      ], { deferVerify: true, root });
      assert.equal(batchReuse.status, 'reused');
      assert.equal(batchReuse.reused_login, true);

      // 6) Brand-new case with runtime batch/date suffix rejected with RUNTIME_BATCH_TITLE_FORBIDDEN
      await assert.rejects(
        () => caseSubmission.submit(pid, {
          kind: 'ui',
          case_id: 'TC-UI-050',
          module: '订单管理',
          title: '订单列表导出(冒烟20261217)',
          start_url: '/admin/orders',
          actions: [{ action: 'click', target: 'text=导出' }],
          assertions: [{ assertion: 'contains', target: 'css=.toast', expected: '导出任务已创建' }],
          preconditions: '已登录系统',
          steps: ['点击导出订单'],
          expected: ['提示导出任务已创建'],
        }, { deferVerify: true, root }),
        (err: unknown) => (err as { code?: string }).code === 'RUNTIME_BATCH_TITLE_FORBIDDEN',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('expands ancestor entry_actions before leaf replay and attributes shared-node failure to failed_node_id', async () => {
    const root = makeTempRoot('autoskill-replay-anchor-');
    try {
      const pid = 'replay-tree';
      projects.create('Replay Tree', 'https://shop.example.test', '电商', pid, root);
      inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'n_goods',
        route_pattern: '/admin/goods/lists.html',
        sample_url: 'https://shop.example.test/admin/goods/lists.html',
        title: '商品列表',
        node_kind: 'page',
        entry_actions: [{ action: 'goto', locator: '/admin/goods/lists.html', display_name: '商品列表', url: 'https://shop.example.test/admin/goods/lists.html' }],
      }, { root });
      inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'n_tab_warehouse',
        route_pattern: '/admin/goods/lists.html',
        sample_url: 'https://shop.example.test/admin/goods/lists.html',
        title: '仓库中商品',
        node_kind: 'tab',
        parent_page_id: 'n_goods',
        entry_actions: [{ action: 'click', locator: 'text=仓库中商品', display_name: '仓库中商品' }],
      }, { root });

      const c48 = makeUiCase('TC-UI-048', '仓库中商品上架', {
        start_url: '/admin/goods/lists.html',
        anchor_node_id: 'n_tab_warehouse',
        case_key: 'ui:n_tab_warehouse|goods|shelve|positive|default',
      });
      const c49 = makeUiCase('TC-UI-049', '仓库中商品批量上架', {
        start_url: '/admin/goods/lists.html',
        anchor_node_id: 'n_tab_warehouse',
        case_key: 'ui:n_tab_warehouse|goods|shelve|positive|batch',
      });
      projects.saveCases(pid, [c48, c49] as unknown as Parameters<typeof projects.saveCases>[1], { root });

      const executedOps: string[] = [];
      const makeMockDriver = (failWarehouseTab: boolean): UiDriver => ({
        async goto(url: string) { executedOps.push(`goto:${url}`); },
        async reload() { executedOps.push('reload'); },
        async count(locator: UiLocator | null) {
          if (failWarehouseTab && locator?.value === '仓库中商品') return 0;
          return 1;
        },
        async visibleCount(locator: UiLocator | null) {
          if (failWarehouseTab && locator?.value === '仓库中商品') return 0;
          return 1;
        },
        async act(locator: UiLocator | null, op: string) {
          executedOps.push(`${op}:${String(locator?.value ?? '')}`);
        },
        async press(_locator: UiLocator | null, key: string | undefined) { executedOps.push(`press:${String(key ?? '')}`); },
        async image() { return null; },
        async screenshot() { /* noop */ },
        async read(_locator: UiLocator | null, what: string) {
          if (what === 'text') return '上架成功';
          if (what === 'visible' || what === 'enabled') return true;
          if (what === 'checked') return false;
          return '';
        },
        async tabAction() { /* noop */ },
        async syncTabs() { /* noop */ },
        async handleDialog() { /* noop */ },
        async enterFrame() { /* noop */ },
        async focusHint() { return null; },
        url() { return 'https://shop.example.test/admin/goods/lists.html'; },
        title() { return '商品列表'; },
      });

      const okOutcome = await runCase(
        makeMockDriver(false),
        c48 as unknown as Parameters<typeof runCase>[1],
        { base_url: 'https://shop.example.test', allowed_origins: ['https://shop.example.test'], timeout_seconds: 0.2 },
        join(root, 'ev-ok'),
        'ok.png',
        { projectId: pid, root },
      );
      assert.equal(okOutcome.status, 'Pass');
      // Shared tab prefix ("click:仓库中商品") must execute BEFORE leaf ("click:上架")!
      const tabIdx = executedOps.indexOf('click:仓库中商品');
      const leafIdx = executedOps.indexOf('click:上架');
      assert.ok(tabIdx >= 0 && leafIdx > tabIdx, `expected shared tab click before leaf click, got ${JSON.stringify(executedOps)}`);

      // Failure on shared tab node must attribute to failed_node_id + impacted_case_count === 2
      const failOutcome = await runCase(
        makeMockDriver(true),
        c48 as unknown as Parameters<typeof runCase>[1],
        { base_url: 'https://shop.example.test', allowed_origins: ['https://shop.example.test'], timeout_seconds: 0.2 },
        join(root, 'ev-fail'),
        'fail.png',
        { projectId: pid, root },
      );
      assert.equal(failOutcome.status, 'Blocked');
      assert.equal(failOutcome.failed_node_id, 'n_tab_warehouse');
      assert.equal(failOutcome.impacted_case_count, 2);
      assert.match(failOutcome.reason, /共享节点 n_tab_warehouse/);
      assert.match(failOutcome.reason, /影响下游 2 条用例/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('builds execution tree with conserved reused_by_count and Radix grouping for legacy unanchored cases', () => {
    const root = makeTempRoot('autoskill-exec-tree-');
    try {
      const pid = 'exec-tree-demo';
      projects.create('Exec Tree Demo', 'https://shop.example.test', '电商', pid, root);
      inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'n_root',
        route_pattern: '/admin',
        title: '后台首页',
        node_kind: 'entry',
      }, { root });
      inventoryMod.upsertAsset(pid, 'page', {
        page_id: 'n_tab_wh',
        route_pattern: '/admin/goods',
        title: '仓库中商品',
        node_kind: 'tab',
        parent_page_id: 'n_root',
      }, { root });

      const anchored1 = makeUiCase('TC-UI-001', '上架商品', { anchor_node_id: 'n_tab_wh', case_key: 'k1' });
      const anchored2 = makeUiCase('TC-UI-002', '修改库存', { anchor_node_id: 'n_tab_wh', case_key: 'k2' });
      const legacy1 = makeUiCase('TC-UI-003', '订单查询', { start_url: '/admin/orders', case_key: 'k3' });
      const legacy2 = makeUiCase('TC-UI-004', '订单导出', { start_url: '/admin/orders', case_key: 'k4' });
      projects.saveCases(pid, [anchored1, anchored2, legacy1, legacy2] as unknown as Parameters<typeof projects.saveCases>[1], { root });

      const res = inventoryMod.buildExecutionTree(pid, { root });
      assert.equal(res.summary.total_cases, 4);
      assert.equal(res.summary.anchored_cases, 2);
      assert.equal(res.summary.radix_grouped_cases, 2);
      const sumRoots = res.tree.reduce((acc, node) => acc + node.reused_by_count, 0);
      assert.equal(sumRoots, res.summary.total_cases);

      const rootNode = res.tree.find((n) => n.node_id === 'n_root');
      assert.equal(rootNode?.reused_by_count, 2);
      assert.equal(rootNode?.children[0]?.node_id, 'n_tab_wh');
      assert.equal(rootNode?.children[0]?.reused_by_count, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('never renders blank step body in cases.js for unnamed popup confirm selectors', () => {
    const casesJs = readFileSync(join(process.cwd(), 'skills/autoskill/app/ui/js/pages/cases.js'), 'utf8');
    const start = casesJs.indexOf('const NAMED_LOCATOR_RE');
    const end = casesJs.indexOf('function candidateDrawerBanner');
    assert.ok(start > 0 && end > start, 'could not locate stepBody helpers in cases.js');
    const snippet = casesJs.slice(start, end);
    const fn = new Function(`${snippet}; return { stepBody };`) as () => {
      stepBody: (step: { locators?: string[]; display_name?: string }, label: string, body: string) => string;
    };
    const { stepBody } = fn();

    // Exact TC-UI-048 popup confirm button reproduction: CSS selector with zero Chinese text/aria-label
    const unnamed = stepBody(
      { locators: ['选择器 .el-message-box__btns .el-button--primary'] },
      '点击',
      '选择器 .el-message-box__btns .el-button--primary',
    );
    assert.equal(unnamed, '选择器 .el-message-box__btns .el-button--primary');

    // When display_name is provided, prefer display_name cleanly
    const named = stepBody(
      { locators: ['选择器 .el-message-box__btns .el-button--primary'], display_name: '确定上架' },
      '点击',
      '选择器 .el-message-box__btns .el-button--primary',
    );
    assert.equal(named, '「确定上架」');
  });
});
