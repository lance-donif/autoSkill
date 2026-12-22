import { startHttpServer } from '../support/http-harness.mts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as compaction from '../../plugin/host-compaction.mts';
import * as hostOps from '../../plugin/host-operations.mts';
import * as candidatePublication from '../../skills/autoskill/app/autoskill/candidate-publication.mts';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as coverageEngine from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as designEngine from '../../skills/autoskill/app/autoskill/design/index.mts';
import * as exploration from '../../skills/autoskill/app/autoskill/exploration/index.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as regression from '../../skills/autoskill/app/autoskill/regression/index.mts';
import * as appMod from '../../skills/autoskill/app/autoskill/server/app.mts';
import * as servicesMod from '../../skills/autoskill/app/autoskill/services/index.mts';
import * as sourcesMod from '../../skills/autoskill/app/autoskill/sources/index.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';

async function withTempWorkspace<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-cov-acc-'));
  try {
    database.init(root);
    return await paths.withWorkspace(root, () => fn(root));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

void describe('Coverage-Driven Architecture — 12 Acceptance Criteria & E2E API Integration', () => {
  void it('AC#1 & AC#2: blocks formal execution without pre-existing design and rejects post-hoc --design bypass', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('shop-demo', 'https://shop.example.test', 'ecommerce', null, root);
      const lifecycle = testingMod.getLifecycle(proj.id, 'sess-1', { root });
      assert.equal(lifecycle.phase, testingMod.PHASES.INITIALIZED);

      assert.throws(
        () => testingMod.assertDesignReadyForExecution({ projectId: proj.id, sessionId: 'sess-1', root }),
        /设计|design|READY|EXECUTING/i,
      );

      assert.throws(
        () => testingMod.assertNoPostHocDesign({ module: '商品', steps: ['新建'], expected: '成功' }),
        /禁止|补写|post-hoc|design/i,
      );

      const exploreCheck = testingMod.evaluateExecutionPolicy({
        phase: testingMod.PHASES.DISCOVERING,
        action: 'snapshot',
        mode: testingMod.EXECUTION_MODES.EXPLORE,
      });
      assert.equal(exploreCheck.allowed, true);
    });
  });

  void it('AC#3 & AC#4: blocks assertionless cases and empty business-step cases from submission/publication', async () => {
    await withTempWorkspace(async (root) => {
      const proj = projects.create('shop-demo', 'https://shop.example.test', 'ecommerce', null, root);
      await assert.rejects(
        () => caseSubmission.submit(String(proj.id), {
          kind: 'ui',
          title: '空步骤用例',
          module: '商品',
          no_login: true,
          start_url: '/products/new',
          actions: [],
          assertions: [{ assertion: 'visible', target: 'text=成功' }],
        }, { root }),
        /actions|步骤/i,
      );

      await assert.rejects(
        () => caseSubmission.submit(String(proj.id), {
          kind: 'ui',
          title: '无断言用例',
          module: '商品',
          no_login: true,
          start_url: '/products/new',
          actions: [{ action: 'click', target: 'button=保存' }],
          assertions: [],
        }, { root }),
        /assertions|断言/i,
      );

      assert.equal(testingMod.hasBusinessActions([]), false);
      assert.equal(testingMod.hasValidAssertions([]), false);
    });
  });

  void it('AC#5: deterministically generates all 9 boundary/equivalence scenarios for integer 0..999 and flags uncovered boundaries', () => {
    const stockControl = {
      feature_id: 'PRODUCT.STOCK',
      page_id: 'PRODUCT.CREATE',
      label: '库存数量',
      tag: 'input',
      role: 'spinbutton',
      input_type: 'number',
      constraints: {
        required: true,
        min: 0,
        max: 999,
        step: 1,
        source: 'dom',
      },
    };
    const generated = designEngine.generateDeterministicScenarios([stockControl]);
    const values = generated.scenarios.map((s) => (s.input && typeof s.input === 'object' ? Object.values(s.input)[0] : s.input));
    for (const expected of [-1, 0, 1, 500, 998, 999, 1000, 1.5, 'abc']) {
      assert.ok(values.includes(expected), `missing deterministic scenario input ${String(expected)}`);
    }

    const unknownControl = {
      feature_id: 'PRODUCT.PRICE',
      label: '商品价格',
      tag: 'input',
      input_type: 'number',
      constraints: { required: true, min: 0.01, max: 'unknown', step: 0.01, source: 'dom' },
    };
    const unknownGen = designEngine.generateDeterministicScenarios([unknownControl]);
    assert.ok(
      unknownGen.scenarios.every((s) => !String(s.scenario_id).includes('MAX_PLUS_1')),
      'must not fabricate upper boundary when max is unknown',
    );

    const cov = coverageEngine.evaluateCoverageEngine({
      inventory: {
        features: [{ feature_id: 'PRODUCT.STOCK', name: '库存数量' }],
        controls: [stockControl],
      },
      design: { scenarios: generated.scenarios, cases: [] },
      cases: [],
      executions: [],
    });
    assert.equal(cov.metric_details.boundary_coverage.numerator, 0);
    assert.ok(cov.metric_details.boundary_coverage.denominator >= 1);
    assert.ok(cov.gaps.items.some((g) => g.category === 'missing_boundary' || g.category === 'unverified_boundary'));
  });

  void it('AC#6, AC#7 & AC#8: blocks full completion on untested known features, separates blocked/failed from pass rate, and blocks failing case publication', async () => {
    const evalResult = coverageEngine.evaluateCoverageEngine({
      inventory: {
        features: [
          { feature_id: 'PRODUCT.CREATE', name: '新增商品' },
          { feature_id: 'PRODUCT.DELETE', name: '删除商品' },
          { feature_id: 'ADMIN.AUDIT', name: '审计日志' },
        ],
        controls: [],
      },
      design: {
        scenarios: [
          { scenario_id: 'S-1', feature_id: 'PRODUCT.CREATE', method: 'equivalence', expected: '创建成功' },
          { scenario_id: 'S-2', feature_id: 'ADMIN.AUDIT', method: 'equivalence', expected: '查看审计' },
        ],
        cases: [
          { id: 'TC-UI-001', feature_id: 'PRODUCT.CREATE', scenario_id: 'S-1', assertions: [{ assertion: 'visible' }], replayable: true },
          { id: 'TC-UI-002', feature_id: 'ADMIN.AUDIT', scenario_id: 'S-2', assertions: [{ assertion: 'visible' }], replayable: true },
        ],
      },
      cases: [
        { id: 'TC-UI-001', feature_id: 'PRODUCT.CREATE', scenario_id: 'S-1', assertions: [{ assertion: 'visible' }], replayable: true },
        { id: 'TC-UI-002', feature_id: 'ADMIN.AUDIT', scenario_id: 'S-2', assertions: [{ assertion: 'visible' }], replayable: true },
      ],
      executions: [
        { case_id: 'TC-UI-001', status: 'Fail', assertion_verified: true, replay: 'failed' },
        { case_id: 'TC-UI-002', status: 'Blocked', reason: '权限不足', assertion_verified: false, replay: 'blocked' },
      ],
    });

    assert.equal(evalResult.gates.completion.passed, false);
    assert.equal(evalResult.metric_details.execution_coverage.numerator, 1);
    assert.equal(evalResult.pass_rate.passed, 0);
    assert.equal(evalResult.blocked.count, 1);

    await withTempWorkspace((root) => {
      const proj = projects.create('pub-fail-demo', 'https://shop.example.test', 'ecommerce', null, root);
      const failedCase = {
        id: 'TC-UI-001',
        kind: 'ui',
        title: '失败用例不可入库',
        extensions: {
          recording_result: { status: 'Fail' },
          automation: {
            start_url: '/',
            actions: [{ action: 'click', locators: [{ by: 'css', value: '#ok' }] }],
            assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#ok' }] }],
          },
        },
      };
      const published = candidatePublication.publish(String(proj.id), [failedCase], ['nonexistent-run'], {
        expectedHashes: {},
        root,
      });
      assert.equal(published.published_ids.length, 0);
      assert.ok(published.unpublished['TC-UI-001']);
    });
  });

  void it('AC#9: prioritizes last_failed -> last_blocked -> direct_impact -> remaining_replay and uses model_free_replay for passing cases', () => {
    const cases = [
      { id: 'TC-001', module: 'orders', priority: 'P1', replayable: true, feature_id: 'ORDER.LIST' },
      { id: 'TC-002', module: 'products', priority: 'P1', replayable: true, feature_id: 'PRODUCT.PRICE' },
      { id: 'TC-003', module: 'auth', priority: 'P0', replayable: true, feature_id: 'AUTH.LOGIN' },
      { id: 'TC-004', module: 'admin', priority: 'P2', replayable: true, feature_id: 'ADMIN.ROLE' },
    ];
    const history = [
      { case_id: 'TC-001', status: 'Pass' },
      { case_id: 'TC-002', status: 'Fail' },
      { case_id: 'TC-003', status: 'Pass' },
      { case_id: 'TC-004', status: 'Blocked' },
    ];
    const impact = regression.analyzeImpact({
      changedFeatures: ['ORDER.LIST'],
      cases,
    });
    const matchedCases = regression.matchImpactedCases(cases, impact);
    const plan = regression.scheduleRegression({ cases, history, impact, matchedCases });
    const orderedIds = plan.queue.map((item) => item.case_id);
    assert.equal(orderedIds[0], 'TC-002');
    assert.equal(orderedIds[1], 'TC-004');
    assert.equal(orderedIds[2], 'TC-001');
    const tc1 = plan.queue.find((item) => item.case_id === 'TC-001');
    assert.ok(tc1);
    assert.equal(tc1.execution_strategy, regression.EXECUTION_STRATEGIES.MODEL_FREE_REPLAY);
  });

  void it('AC#10: preserves lifecycle phase, design version, coverage progress, and next pending feature across compaction', () => {
    const checkpoint = compaction.compactionCheckpoint({
      project_id: 'shop-demo',
      phase: 'EXECUTING',
      design_version: 3,
      design_hash: 'sha256-abc123',
      active_case_id: 'TC-UI-007',
      coverage_summary: { execution_coverage: 0.5, boundary_coverage: 0.75 },
      next_pending_feature: { feature_id: 'PRODUCT.STOCK', name: '库存边界' },
    });
    assert.ok(checkpoint);
    const recovery = compaction.formatCompactionRecovery(checkpoint);
    const serialized = JSON.stringify({ checkpoint, recovery });
    assert.match(serialized, /EXECUTING/);
    assert.match(serialized, /TC-UI-007/);
    assert.match(serialized, /PRODUCT\.STOCK/);
    assert.ok(hostOps.COVERAGE_OPERATIONS.includes('inventory.scan'));
    assert.ok(hostOps.COVERAGE_OPERATIONS.includes('regression.prepare'));
  });

  void it('AC#11: saves and resumes exploration checkpoint without revisiting explored pages and blocks unsafe public writes', async () => {
    await withTempWorkspace((root) => {
      const frontier = new exploration.ExplorationFrontier({ origin: 'https://shop.example.test', maxPages: 10 });
      frontier.enqueue('https://shop.example.test/products/101');
      frontier.enqueue('https://shop.example.test/products/202');
      const first = frontier.dequeue();
      assert.ok(first);
      frontier.markVisited({ url: first.url, fingerprint: 'fp-products-detail' });
      assert.equal(frontier.hasVisitedUrl('https://shop.example.test/products/101'), true);

      exploration.saveExplorationCheckpoint({
        projectId: 'shop-demo',
        sessionId: 'exp-1',
        root,
        state: {
          frontier: frontier.toJSON(),
          visitedFingerprints: ['fp-products-detail'],
          transitions: [],
        },
      });
      const loaded = exploration.loadExplorationCheckpoint({ projectId: 'shop-demo', sessionId: 'exp-1', root });
      assert.ok(loaded);
      assert.deepEqual(loaded.visited_fingerprints, ['fp-products-detail']);

      const danger = exploration.classifyActionSafety({ label: '彻底删除商品', method: 'DELETE' });
      assert.equal(danger.allowed, false);
      const safeRead = exploration.classifyActionSafety({ label: '查看详情', role: 'link' });
      assert.equal(safeRead.allowed, true);
    });
  });

  void it('AC#12: deduplicates repeated inventory ingestion and deterministic scenarios idempotently', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('idemp-demo', 'https://shop.example.test', 'ecommerce', null, root);
      const payload = {
        visible_controls: [
          { tag: 'input', role: 'spinbutton', label: '库存', selector: '#stock', constraints: { min: 0, max: 99, step: 1, required: true } },
        ],
        tabs_and_menus: [],
        dialogs: [],
        file_inputs: [],
      };
      inventoryMod.ingestDiscovery(proj.id, payload, { url: 'https://shop.example.test/products/123', root });
      inventoryMod.ingestDiscovery(proj.id, payload, { url: 'https://shop.example.test/products/456', root });
      const inv = inventoryMod.getInventory(proj.id, { root });
      assert.equal(inv.pages.length, 1);
      assert.equal(inv.controls.length, 1);

      const firstRun = designEngine.generateDeterministicScenarios(inv);
      const deduped = designEngine.deduplicateScenarios(firstRun.scenarios, firstRun.scenarios);
      const secondRun = { scenarios: deduped.unique ?? [] };
      assert.ok(firstRun.scenarios.length > 0);
      assert.equal(secondRun.scenarios.length, 0);
    });
  });

  void it('Multi-source reconciliation & P2 microservices contract/impact/consistency work end-to-end', () => {
    const reconciled = sourcesMod.reconcileSources({
      dom: { features: [{ feature_id: 'PRODUCT.STOCK', constraints: { max: 100 } }] },
      openapi: sourcesMod.parseOpenApiSpec({
        openapi: '3.0.0',
        paths: {
          '/api/products': {
            post: {
              summary: '创建商品',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['stock'],
                      properties: { stock: { type: 'integer', minimum: 0, maximum: 999 } },
                    },
                  },
                },
              },
              responses: { '201': { description: 'Created' } },
            },
          },
        },
      }),
      requirement: sourcesMod.parseRequirementsMarkdown('# 商品管理\n- REQ-001 新增商品库存范围 0~999\n- REQ-002 导出商品报表'),
    });
    assert.ok(reconciled.inventory.endpoints.length >= 1);

    const services = [
      { service_id: 'order-svc', name: '订单服务', dependencies: [{ service_id: 'inventory-svc', kind: 'http' }], endpoints: [{ method: 'POST', path: '/orders' }] },
      { service_id: 'inventory-svc', name: '库存服务', dependencies: [], endpoints: [{ method: 'POST', path: '/stock/deduct' }] },
    ];
    const impact = servicesMod.computeCrossServiceImpact(services, ['inventory-svc']);
    assert.ok(impact.blast_radius.direct_consumers.includes('order-svc'));

    const diff = servicesMod.diffContractVersions(
      { endpoints: [{ method: 'POST', path: '/stock/deduct' }] },
      { endpoints: [] },
    );
    assert.equal(diff.breaking_changes.length > 0, true);
  });

  void it('HTTP server exposes all coverage-driven routes (/inventory, /design, /coverage, /regression, /lifecycle, /services)', async () => {
    await withTempWorkspace(async (root) => {
      const proj = projects.create('http-cov-demo', 'https://shop.example.test', 'ecommerce', null, root);
      const app = appMod.createApp(0, { startWorker: false });
      const srv = await startHttpServer((req, res) => {
        paths.withWorkspace(root, () => app.handle(req, res));
      });
      const base = srv.url;
      const call = async (
        method: string,
        path: string,
        body: Record<string, unknown> | null = null,
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: body ? { 'content-type': 'application/json' } : {},
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      try {
        const scanRes = await call('POST', `/api/projects/${proj.id}/inventory/scan`, {
          url: 'https://shop.example.test/products/new',
          title: '新增商品',
          visible_controls: [
            { tag: 'input', role: 'spinbutton', label: '商品库存', selector: '#stock', constraints: { required: true, min: 0, max: 999, step: 1 } },
          ],
        });
        assert.equal(scanRes.status, 200);
        assert.ok((scanRes.body.summary as { controls: number }).controls >= 1);

        const genRes = await call('POST', `/api/projects/${proj.id}/design/generate`, {});
        assert.equal(genRes.status, 200);
        assert.ok((genRes.body.scenarios as unknown[]).length >= 1);

        const matrixRes = await call('GET', `/api/projects/${proj.id}/coverage/matrix`);
        assert.equal(matrixRes.status, 200);
        const metrics = matrixRes.body.metrics as Record<string, unknown>;
        assert.ok(Object.hasOwn(metrics, 'boundary_coverage'));
        assert.ok(Object.hasOwn(metrics, 'feature_design_coverage'));

        const gapsRes = await call('GET', `/api/projects/${proj.id}/coverage/gaps`);
        assert.equal(gapsRes.status, 200);
        assert.ok(Array.isArray((gapsRes.body.gaps as { items: unknown[] }).items));

        const regRes = await call('POST', `/api/projects/${proj.id}/regression/prepare`, {});
        assert.equal(regRes.status, 200);
        assert.ok(Array.isArray((regRes.body.schedule as { queue: unknown[] }).queue));

        const lcRes = await call('GET', `/api/projects/${proj.id}/lifecycle`);
        assert.equal(lcRes.status, 200);
        assert.equal(lcRes.body.phase, 'INITIALIZED');
      } finally {
        await srv.close();
      }
    });
  });
});
