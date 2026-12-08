import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as casePlans from '../skills/autoskill/app/autoskill/case-plans.mjs';
import * as caseSubmission from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mjs';
import * as contextService from '../skills/autoskill/app/autoskill/context-service.mjs';
import * as coverage from '../skills/autoskill/app/autoskill/coverage.mjs';
import * as dependencyGraph from '../skills/autoskill/app/autoskill/dependency-graph.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as inPageAsserter from '../skills/autoskill/app/autoskill/in-page-asserter.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as api from '../skills/autoskill/app/autoskill/replay/api.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import * as ui from '../skills/autoskill/app/autoskill/replay/ui.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { validateSheet } from '../skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs';
import * as taskWorkbookData from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';

test('dependency-graph builds bounded DAG anchored at create_product, extracts PRD formulas, and degrades gracefully', () => {
  const mixedCaps = dependencyGraph.classifyPageCapabilities({
    prompt: '测试订单页与顶部统计汇总卡片',
  });
  assert.deepEqual(mixedCaps.sort(), ['analytical_calc', 'stateful_flow']);

  const dag = dependencyGraph.buildBoundedDag({
    targetPage: 'order_page',
    prompt: '测试订单页',
    navItems: [
      { label: '商品管理', url: 'https://portal.example.test/products' },
      { label: '商城下单', url: 'https://shop.example.test/checkout' },
    ],
  });
  assert.equal(dag.anchor_stop, 'create_product');
  assert.equal(dag.category_strategy, 'reuse_existing');
  assert.equal(dag.cleanup_requested, false);
  assert.equal(dag.db_access, false);
  assert.equal(dag.payment_available, false);
  assert.equal(dag.degraded, true);
  assert.ok(dag.nodes.some((n) => n.id === 'N1_create_product' && n.status === 'active'));
  assert.ok(dag.nodes.some((n) => n.id === 'N2_create_order' && n.status === 'active'));
  assert.ok(dag.nodes.some((n) => n.id === 'N3_order_page' && n.mode === 'closed_loop'));
  assert.ok(!dag.nodes.some((n) => n.id === 'N0_create_category'));
  assert.ok(!dag.nodes.some((n) => n.id === 'N4_cleanup'));

  const customDag = dependencyGraph.buildBoundedDag({
    targetPage: 'order_page',
    prompt: '新增数码分类并测试订单页，测完清理测试数据',
    navItems: [
      { label: '商品管理', url: 'https://portal.example.test/products' },
      { label: '商城下单', url: 'https://shop.example.test/checkout' },
    ],
  });
  assert.equal(customDag.category_strategy, 'create_if_requested');
  assert.equal(customDag.cleanup_requested, true);
  assert.ok(customDag.nodes.some((n) => n.id === 'N0_create_category'));
  assert.ok(customDag.nodes.some((n) => n.id === 'N4_cleanup'));

  const degradedDag = dependencyGraph.buildBoundedDag({
    targetPage: 'order_page',
    prompt: '测试订单页',
    permissions: { create_product: false },
  });
  assert.equal(degradedDag.degraded, true);
  const orderNode = degradedDag.nodes.find((n) => n.id === 'N3_order_page');
  assert.equal(orderNode.mode, 'existing_data_only');

  const formulas = dependencyGraph.extractPrdFormulas('# 报表口径\n- 客单价 = 实付总额 / 成交单数\n- 转化率 = 下单人数 / 访客数');
  assert.equal(formulas.length, 2);
  assert.equal(formulas[0].metric, '客单价');
});

test('in-page-asserter and replay/ui evaluate table_sum_equals, formula_equals, pagination guard, and ensure_ready', async () => {
  assert.equal(inPageAsserter.selectReportTrack({ prdPath: 'docs/report-prd.md' }).track, 'prd_formula');
  assert.equal(inPageAsserter.selectReportTrack({}).track, 'in_page_consistency');

  // Fake driver exercising real replay/ui.mjs evaluate() and _runFlow() ensure_ready hooks
  const domState = {
    '#rows td.amount': ['¥1,200.50', '¥799.50'],
    '#total': ['¥2,000.00'],
    '#avg-price': ['¥250.00'],
    '#paid-sum': ['¥1,000.00'],
    '#order-cnt': ['4'],
    '#next-btn': [],
    '#total-cnt': ['共 2 条'],
    '#goods-status': ['草稿'],
    '#goods-stock': ['0'],
    '#btn-publish': ['上架'],
    '#input-stock': ['0'],
  };
  const fakeDriver = {
    currentUrl: 'https://portal.example.test/products/1',
    url() { return Promise.resolve(this.currentUrl); },
    title() { return Promise.resolve('测试页'); },
    goto(u) { this.currentUrl = u; return Promise.resolve(); },
    count(loc) {
      const arr = domState[loc.value] || [];
      return Promise.resolve(arr.length);
    },
    read(loc, what) {
      const arr = domState[loc.value] || [];
      const val = arr[loc.nth ?? 0];
      if (what === 'visible' || what === 'enabled') return Promise.resolve(val !== undefined);
      return Promise.resolve(val ?? '');
    },
    act(loc, op, val) {
      if (op === 'click' && loc.value === '#btn-publish') {
        domState['#goods-status'] = ['已上架'];
      }
      if (op === 'fill' && loc.value === '#input-stock') {
        domState['#goods-stock'] = [String(val)];
      }
      return Promise.resolve();
    },
    screenshot() { return Promise.resolve(false); },
  };

  // 1. Live replay/ui.mjs table_sum_equals passes when sum matches
  const [sumPass, sumActual] = await ui.evaluate(
    fakeDriver,
    ui._prepare_assertion({
      assertion: 'table_sum_equals',
      locators: [{ by: 'css', value: '#rows td.amount' }],
      summary_target: '#total',
      value_kind: 'currency',
      pagination: { mode: 'auto_detect', next_page_target: '#next-btn', total_count_target: '#total-cnt' },
    }),
    { by: 'css', value: '#rows td.amount' },
  );
  assert.equal(sumPass, true);
  assert.equal(sumActual, 2000);

  // 2. Live replay/ui.mjs table_sum_equals pagination guard skips false-positive failure when truncated
  domState['#total'] = ['¥9,999.00'];
  domState['#total-cnt'] = ['共 50 条'];
  const [truncPass, truncActual] = await ui.evaluate(
    fakeDriver,
    ui._prepare_assertion({
      assertion: 'table_sum_equals',
      locators: [{ by: 'css', value: '#rows td.amount' }],
      summary_target: '#total',
      value_kind: 'currency',
      pagination: { mode: 'auto_detect', total_count_target: '#total-cnt' },
    }),
    { by: 'css', value: '#rows td.amount' },
  );
  assert.equal(truncPass, true);
  assert.match(String(truncActual), /跳过全表累加防误报/);
  domState['#total'] = ['¥2,000.00'];

  // 3. Live replay/ui.mjs formula_equals evaluates PRD expression from live DOM elements
  const [formPass, formActual] = await ui.evaluate(
    fakeDriver,
    ui._prepare_assertion({
      assertion: 'formula_equals',
      locators: [{ by: 'css', value: '#avg-price' }],
      expression: 'paid / cnt',
      variables_targets: { paid: '#paid-sum', cnt: '#order-cnt' },
      value_kind: 'currency',
    }),
    { by: 'css', value: '#avg-price' },
  );
  assert.equal(formPass, true);
  assert.equal(formActual, 250);

  // 4. Live replay/ui.mjs _runFlow executes ensure_ready auto-publish and restock healing
  const flowOutcome = await ui._runFlow(
    fakeDriver,
    {
      start_url: '/products/1',
      actions: [],
      assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#goods-status' }], oracle: { source: 'explicit' } }],
      ensure_ready: {
        enabled: true,
        status_target: '#goods-status',
        target_status: ['已上架', '在售'],
        publish_actions: [{ action: 'click', locators: [{ by: 'css', value: '#btn-publish' }] }],
        stock_target: '#goods-stock',
        min_stock: 10,
        restock_actions: [{ action: 'fill', locators: [{ by: 'css', value: '#input-stock' }], value: '50' }],
      },
    },
    { base_url: 'https://portal.example.test', allowed_origins: ['https://portal.example.test'], timeout_seconds: 2 },
    null,
    'shot',
  );
  assert.equal(flowOutcome.status, 'Pass');
  assert.equal(domState['#goods-status'][0], '已上架');
  assert.equal(domState['#goods-stock'][0], '50');
  assert.ok(Array.isArray(flowOutcome.healing_actions) && flowOutcome.healing_actions.length >= 2);
});

test('dynamic variables work end-to-end across ir, execution-inputs strict check, replay/api, and codegen', () => {
  assert.deepEqual(ir.unresolved_variables('商品_{{timestamp}}_{{random:8}}_{{run_seq}}'), []);

  // Without explicit scope, ir.expand still expands built-ins instead of leaking raw template text
  const unscoped = ir.expand('无作用域_{{timestamp}}_{{random:6}}');
  assert.ok(!unscoped.includes('{{'));

  // Scoped run_seq increments with seq option
  ir.with_expansion_scope(() => {
    const first = ir.expand('商品_{{timestamp}}_{{random:8}}_#{{run_seq}}');
    const second = ir.expand('商品_{{timestamp}}_{{random:8}}_#{{run_seq}}');
    assert.equal(first, second);
    assert.match(first, /^商品_\d+_[0-9a-f]{8}_#3$/);
  }, { seq: 3 });

  // strictVariables / findMissingVariables does not flag built-ins as missing
  const casesMap = {
    'TC-DYN-1': {
      id: 'TC-DYN-1',
      kind: 'ui',
      extensions: {
        automation: {
          start_url: '/products/new',
          actions: [{ action: 'fill', locators: [{ by: 'css', value: '#name' }], value: '测试商品_{{timestamp}}_{{random:6}}' }],
          assertions: [],
        },
      },
    },
  };
  const missingCheck = executionInputs.findMissingVariables(casesMap, ['TC-DYN-1'], {});
  assert.deepEqual(missingCheck.missing, []);

  // replay/api fill expands built-in dynamic variables
  const apiFilled = api.fill({ name: '订单_{{timestamp}}_{{random:4}}' }, {});
  assert.match(apiFilled.name, /^订单_\d+_[0-9a-f]{4}$/);

  // codegen emits built-in dynamic variable runtime and table_sum_equals / formula_equals support
  const exported = codegen.script([
    {
      id: 'TC-EXP-1',
      title: '导出校验',
      kind: 'ui',
      extensions: {
        automation: {
          start_url: '/report',
          actions: [{ action: 'fill', locators: [{ by: 'css', value: '#q' }], value: 'item_{{timestamp}}_{{random:4}}' }],
          assertions: [
            { assertion: 'table_sum_equals', locators: [{ by: 'css', value: '.row-val' }], summary_target: '#sum' },
            { assertion: 'formula_equals', locators: [{ by: 'css', value: '#avg' }], expression: '100 / 4' },
          ],
        },
      },
    },
  ], 'https://portal.example.test', 'playwright');
  assert.ok(exported.includes('table_sum_equals'));
  assert.ok(exported.includes('formula_equals'));
  assert.ok(exported.includes('builtinVar'));
});

test('end-to-end plan.write -> 14-column Excel validation -> plan.show -> casePlans.save -> contextService wiring', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-e2e-scheme-b-'));
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  const prevDeliv = process.env.AUTOSKILL_DELIVERY_DIR;
  const prevSkill = process.env.AUTOSKILL_CASE_SKILL;
  try {
    const root = join(tmp, 'ws');
    const deliv = join(tmp, 'deliveries');
    const skillDir = join(tmp, 'case-skill');
    mkdirSync(root, { recursive: true });
    mkdirSync(deliv, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    process.env.AUTOSKILL_WORKSPACE = root;
    process.env.AUTOSKILL_DELIVERY_DIR = deliv;
    process.env.AUTOSKILL_CASE_SKILL = skillDir;
    const prdFile = join(tmp, 'report-prd.md');
    writeFileSync(prdFile, '# 订单与报表需求\n- 客单价 = 实付总额 / 成交单数\n', 'utf8');

    projects.createProject('示例商城', 'https://portal.example.test/orders', '商城', 'mall-e2e', root);

    // 1. contextService returns real bounded dag_plan and report_track
    const ctx = contextService.context('mall-e2e', {
      prompt: '测试订单页',
      prdPath: prdFile,
      root,
    });
    assert.ok(ctx.dag_plan);
    assert.equal(ctx.dag_plan.anchor_stop, 'create_product');
    assert.equal(ctx.dag_plan.category_strategy, 'reuse_existing');
    assert.equal(ctx.report_track.track, 'prd_formula');

    // 2. plan.write with 1:N covers + prdPath generates a VALID 14-column Excel report (test_report.status === 'ready')
    const payload = {
      features: [
        {
          id: 'F01',
          module: '商城-商品-商品管理-创建商品',
          name: '创建商品',
          kind: 'flow',
          scenarios: [
            { id: 'F01-S1', type: '正常', name: '新建并上架商品' },
            { id: 'F01-S2', type: '异常', name: '商品名称为空拦截' },
          ],
        },
        {
          id: 'F02',
          module: '商城-订单-订单管理-订单闭环',
          name: '订单闭环',
          kind: 'flow',
          scenarios: [
            { id: 'F02-S1', type: '正常', name: '下单并进入订单页验证待付款' },
            { id: 'F02-S2', type: '异常', name: '非法取消操作拦截' },
          ],
        },
      ],
      cases: [
        {
          id: 'TC-FLOW-001',
          type: 'flow',
          covers: ['F01-S1', 'F02-S1'],
          module: '商城-订单-订单管理-订单闭环',
          title: '创建商品并下单到订单页闭环验证',
          steps: ['1. 选择已有分类创建商品并输入名称', '2. 点击【提交订单】完成下单', '3. 打开订单管理页查看订单状态'],
          expected: ['1. 商品保存并上架成功', '2. 生成新订单号', '3. 订单页展示新生成的待付款订单'],
        },
        {
          id: 'TC-002',
          scenario: 'F01-S2',
          module: '商城-商品-商品管理-创建商品',
          title: '商品名称为空提交拦截',
          steps: ['1. 不填商品名称直接点击【保存】'],
          expected: ['1. 页面提示商品名称必填'],
        },
        {
          id: 'TC-003',
          scenario: 'F02-S2',
          module: '商城-订单-订单管理-订单闭环',
          title: '已完成订单不可取消拦截',
          steps: ['1. 在已完成订单行检查操作区'],
          expected: ['1. 【取消订单】按钮禁用或不可见'],
        },
      ],
    };

    const written = plan.write('mall-e2e', payload, {
      prdPath: prdFile,
      requirement: '测试订单页',
      strictStructure: true,
      root,
    });
    assert.equal(written.coverage.passed, true);
    assert.equal(written.report_track.track, 'prd_formula');
    assert.ok(written.report_track.extracted_formulas.length >= 1);
    assert.equal(written.dag_plan.anchor_stop, 'create_product');
    assert.equal(written.test_report?.status, 'ready', `Expected ready 14-col workbook, got: ${JSON.stringify(written.test_report)}`);
    assert.ok(written.delivery_excel && existsSync(written.delivery_excel));
    // Verify the generated 14-column workbook passes strict structural validator directly
    const book = loadWorkbook(written.delivery_excel);
    try {
      const sheet = book.getSheet('功能测试用例');
      const checked = validateSheet(sheet, { expectedCases: 3 });
      assert.equal(checked.ok, true, `Workbook validator failed: ${checked.errors.join('; ')}`);
    } finally {
      book.close();
    }

    // 3. plan.show round-trips covers, dag_plan, and report_track without loss
    const shown = plan.show({ projectId: 'mall-e2e', root });
    const flowCase = shown.cases.find((c) => c.id === 'TC-FLOW-001');
    assert.deepEqual(flowCase.covers, ['F01-S1', 'F02-S1']);
    assert.equal(shown.dag_plan.anchor_stop, 'create_product');
    assert.equal(shown.report_track.track, 'prd_formula');

    // 4. casePlans.get / save preserves covers and exports valid workbook rows (C column trace === leaf name, M column remarks has covers)
    const view = casePlans.get('mall-e2e', '', { root });
    const saved = casePlans.save(
      'mall-e2e',
      { id: 'TC-FLOW-001', remarks: '闭环主用例', covers: ['F01-S1', 'F02-S1'] },
      { caseId: 'TC-FLOW-001', expectedRevision: view.revision, root },
    );
    const savedFlow = saved.rows.find((r) => r.id === 'TC-FLOW-001');
    assert.deepEqual(savedFlow.covers, ['F01-S1', 'F02-S1']);

    // 5. Verify fail_impacted_scenarios exposure and 14-column row compliance
    const covEval = coverage.evaluate(coverage.normalizeDesign(payload, { strictStructure: true }), {
      caseStatuses: { 'TC-FLOW-001': '失败', 'TC-002': '通过', 'TC-003': '通过' },
    });
    assert.deepEqual(covEval.fail_impacted_scenarios, ['F01-S1', 'F02-S1']);
    assert.match(covEval.next_required_action, /F01-S1/);

    const [wbRows] = taskWorkbookData.rows({
      schema: 1,
      kind: 'run',
      task_id: 'task-1',
      project_id: 'mall-e2e',
      project: { id: 'mall-e2e', name: '示例商城', base_url: 'https://portal.example.test', start_url: 'https://portal.example.test' },
      title: '闭环测试',
      status: 'completed',
      run_ids: ['run-1'],
      cases: [
        {
          definition: {
            id: 'TC-FLOW-001',
            title: '创建商品并下单闭环验证',
            module: '订单闭环',
            covers: ['F01-S1', 'F02-S1'],
            steps: ['1. 创建商品', '2. 下单'],
            expected: ['1. 商品创建成功', '2. 下单成功'],
            extensions: {
              test_case_document: {
                business_path: ['商城', '订单', '订单管理', '订单闭环'],
              },
            },
          },
          result: { status: 'Fail', reason: '订单列表未显示新订单' },
          run_id: 'run-1',
          evidence_valid: true,
        },
      ],
      results: [],
      sources: {},
      notes: [],
      metadata: {},
    });
    assert.equal(wbRows[0].trace, '订单闭环');
    assert.ok(wbRows[0].remarks.includes('覆盖场景(2)：F01-S1, F02-S1'));
    assert.ok(wbRows[0].remarks.includes('当前失败影响上述全部关联场景验收'));
  } finally {
    if (prevWs === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else process.env.AUTOSKILL_WORKSPACE = prevWs;
    if (prevDeliv === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_DELIVERY_DIR');
    else process.env.AUTOSKILL_DELIVERY_DIR = prevDeliv;
    if (prevSkill === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else process.env.AUTOSKILL_CASE_SKILL = prevSkill;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI argument parser and caseSubmission support context --prd, check table_sum_equals/formula_equals, ensure_ready, covers, and oracle safety', async () => {
  // 1. CLI parser accepts context --prd --requirement and check table_sum_equals / formula_equals with extra flags
  const parsedCtx = cliArguments.parseCommand(['context', 'mall-e2e', '--requirement', '测试订单页', '--prd', 'docs/prd.md']);
  assert.equal(parsedCtx.command, 'context');
  assert.equal(parsedCtx.requirement, '测试订单页');
  assert.equal(parsedCtx.source_doc, 'docs/prd.md');

  const parsedCheckSum = cliArguments.parseCommand([
    'check', 'table_sum_equals', '.row-amount', '#total-amount',
    '--value-kind', 'currency', '--tolerance', '0.02',
    '--pagination-json', '{"mode":"auto_detect","total_count_target":"#total-cnt"}',
  ]);
  assert.equal(parsedCheckSum.kind, 'table_sum_equals');
  assert.equal(parsedCheckSum.value_kind, 'currency');
  assert.equal(parsedCheckSum.tolerance, 0.02);

  const parsedCheckFormula = cliArguments.parseCommand([
    'check', 'formula_equals', '#avg-price', 'paid / cnt',
    '--variables-targets-json', '{"paid":"#paid","cnt":"#cnt"}',
  ]);
  assert.equal(parsedCheckFormula.kind, 'formula_equals');
  assert.equal(parsedCheckFormula.expected, 'paid / cnt');

  // 2. caseSubmission.submit persists ensure_ready, covers, and blocks silent formula tampering without --update-expected
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-submit-er-'));
  try {
    const root = join(tmp, 'ws');
    mkdirSync(root, { recursive: true });
    projects.createProject('提交测试商城', 'https://portal.example.test', '商城', 'submit-mall', root);

    const stubRunner = {
      queue: () => ({ id: 'run-stub-1' }),
      run: () => ({ id: 'run-stub-1' }),
      create: () => ({ id: 'run-stub-1' }),
      publicRun: (r) => r,
    };
    const stubJobs = { enqueue: () => ({ id: 'job-stub-1', run_id: 'run-stub-1' }) };

    const receipt = await caseSubmission.submit('submit-mall', {
      title: '创建商品并校验客单价公式',
      start_url: '/products',
      no_login: true,
      covers: ['F01-S1', 'F02-S1'],
      actions: [{ action: 'click', target: '#create-btn' }],
      assertions: [
        {
          assertion: 'formula_equals',
          target: '#avg-price',
          expression: 'paid / cnt',
          variables_targets: { paid: '#paid', cnt: '#cnt' },
        },
      ],
      ensure_ready: {
        enabled: true,
        status_target: '#status',
        publish_actions: [{ action: 'click', target: '#publish-btn' }],
        stock_target: '#stock',
        min_stock: 5,
        restock_actions: [{ action: 'fill', target: '#stock-input', value: '20' }],
      },
    }, { runner: stubRunner, jobs: stubJobs, root });

    const staged = candidatePublication.read(receipt.candidate_id, root);
    const savedCase = staged.cases[0];
    assert.deepEqual(savedCase.extensions.covers, ['F01-S1', 'F02-S1']);
    assert.equal(savedCase.extensions.automation.ensure_ready.enabled, true);
    assert.equal(savedCase.extensions.automation.ensure_ready.publish_actions[0].locators[0].value, '#publish-btn');

    // Publish case into active case library to test oracle safety on update
    projects.saveCases('submit-mall', [savedCase], { root });

    await assert.rejects(
      () => caseSubmission.submit('submit-mall', {
        title: '创建商品并校验客单价公式',
        start_url: '/products',
        no_login: true,
        actions: [{ action: 'click', target: '#create-btn' }],
        assertions: [
          {
            assertion: 'formula_equals',
            target: '#avg-price',
            expression: '0 + 0',
            variables_targets: { paid: '#paid', cnt: '#cnt' },
          },
        ],
      }, { updateCaseId: savedCase.id, updateExpected: false, runner: stubRunner, jobs: stubJobs, root }),
      /update-expected|update_expected|预期/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
