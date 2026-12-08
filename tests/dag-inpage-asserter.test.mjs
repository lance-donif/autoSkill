import test from 'node:test';
import assert from 'node:assert/strict';

import * as dependencyGraph from '../skills/autoskill/app/autoskill/dependency-graph.mjs';
import * as inPageAsserter from '../skills/autoskill/app/autoskill/in-page-asserter.mjs';
import * as coverage from '../skills/autoskill/app/autoskill/coverage.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import * as taskWorkbookData from '../skills/autoskill/app/autoskill/task-workbook-data.mjs';

test('dependency-graph builds bounded DAG anchored at create_product and degrades gracefully', () => {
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
});

test('in-page-asserter handles dual-track PRD formulas, pagination guard, and numeric tolerances', () => {
  assert.equal(inPageAsserter.selectReportTrack({ prdPath: 'docs/report-prd.md' }).track, 'prd_formula');
  assert.equal(inPageAsserter.selectReportTrack({}).track, 'in_page_consistency');

  const currencyOk = inPageAsserter.evaluateTableSumEquals({
    rowValues: ['¥1,200.50', '¥799.50'],
    summaryValue: '¥2,000.00',
    valueKind: 'currency',
  });
  assert.equal(currencyOk.passed, true);
  assert.equal(currencyOk.skipped, false);

  const integerFail = inPageAsserter.evaluateTableSumEquals({
    rowValues: ['10', '5'],
    summaryValue: '16',
    valueKind: 'integer',
  });
  assert.equal(integerFail.passed, false);

  const truncatedSkip = inPageAsserter.evaluateTableSumEquals({
    rowValues: ['¥100.00', '¥200.00'],
    summaryValue: '¥5,000.00',
    valueKind: 'currency',
    pagination: { mode: 'auto_detect', has_next_page: true, declared_total: 50, current_row_count: 2 },
  });
  assert.equal(truncatedSkip.passed, true);
  assert.equal(truncatedSkip.skipped, true);
  assert.equal(truncatedSkip.skipped_reason, 'pagination_truncated');

  const pctOk = inPageAsserter.evaluatePercentageSum({
    values: ['33.33%', '33.33%', '33.33%'],
  });
  assert.equal(pctOk.passed, true);

  const formulaOk = inPageAsserter.evaluatePrdFormula({
    expression: 'paid_amount / order_count',
    variables: { paid_amount: '¥1,000.00', order_count: '4' },
    actualValue: '¥250.00',
    valueKind: 'currency',
  });
  assert.equal(formulaOk.passed, true);
});

test('replay/ir expands built-in dynamic variables consistently within scope without missing_variable error', () => {
  const refs = ir.unresolved_variables('商品_{{timestamp}}_{{random:8}}');
  assert.deepEqual(refs, []);

  ir.with_expansion_scope(() => {
    const first = ir.expand('商品_{{timestamp}}_{{random:8}}');
    const second = ir.expand('商品_{{timestamp}}_{{random:8}}');
    assert.equal(first, second);
    assert.match(first, /^商品_\d+_[0-9a-f]{8}$/);
  });
});

test('coverage and task-workbook-data support 1:N covers mapping and fail_impacted', () => {
  const payload = {
    features: [
      {
        id: 'F01',
        module: '商品',
        name: '创建商品',
        kind: 'flow',
        scenarios: [
          { id: 'F01-S1', type: '正常', name: '新建并上架商品' },
          { id: 'F01-S2', type: '异常', name: '必填项为空拦截' },
        ],
      },
      {
        id: 'F02',
        module: '订单',
        name: '订单闭环',
        kind: 'flow',
        scenarios: [
          { id: 'F02-S1', type: '正常', name: '下单并查看待付款订单' },
          { id: 'F02-S2', type: '异常', name: '无权限取消失败' },
        ],
      },
    ],
    cases: [
      {
        id: 'TC-FLOW-001',
        type: 'flow',
        covers: ['F01-S1', 'F02-S1'],
        title: '创建商品并下单到订单页闭环验证',
      },
      { id: 'TC-002', scenario: 'F01-S2', title: '商品必填项为空拦截' },
      { id: 'TC-003', scenario: 'F02-S2', title: '无权限取消失败' },
    ],
  };
  const design = coverage.normalizeDesign(payload, { strictStructure: true });
  const report = coverage.evaluate(design, {
    caseStatuses: { 'TC-FLOW-001': '失败', 'TC-002': '通过', 'TC-003': '通过' },
  });
  assert.equal(report.granularity_warnings.length, 0);
  assert.equal(report.passed, true);
  assert.equal(report.matrix.find((m) => m.scenario_id === 'F01-S1').fail_impacted, true);
  assert.equal(report.matrix.find((m) => m.scenario_id === 'F02-S1').fail_impacted, true);

  const [rows] = taskWorkbookData.rows({
    schema: 1,
    kind: 'run',
    task_id: 'task-1',
    project_id: 'proj-1',
    project: { id: 'proj-1', name: '示例商城', base_url: 'https://portal.example.test', start_url: 'https://portal.example.test' },
    title: '闭环测试',
    status: 'completed',
    run_ids: ['run-1'],
    cases: [
      {
        definition: {
          id: 'TC-FLOW-001',
          title: '创建商品并下单闭环验证',
          module: '订单',
          covers: ['F01-S1', 'F02-S1'],
          steps: ['1. 创建商品', '2. 下单', '3. 订单页查看'],
          expected: ['1. 商品创建成功', '2. 下单成功', '3. 订单列表出现对应订单'],
          extensions: {
            test_case_document: {
              business_path: ['商城', '订单', '闭环验证'],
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
  assert.equal(rows.length, 1);
  assert.ok(rows[0].trace.includes('覆盖 2 场景'));
  assert.ok(rows[0].remarks.includes('覆盖场景(2)：F01-S1, F02-S1'));
  assert.ok(rows[0].remarks.includes('当前失败影响上述全部关联场景验收'));
});
