import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { startHttpServer } from '../support/http-harness.mts';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as coverage from '../../skills/autoskill/app/autoskill/coverage.mts';
import {
  buildStructuredEvidence,
  EIGHT_METRIC_KEYS,
  evaluateAssertionVerification,
  evaluateCoverageEngine,
  evaluateReplayEvidence,
} from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import { handleDesignAppend } from '../../skills/autoskill/app/autoskill/server/coverage-routes.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import { compareWorkbooks } from '../../skills/autoskill/app/autoskill/delivery-layout.mts';
import { sha256, stableJson } from '../../skills/autoskill/app/autoskill/files.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import { isStalePublishedResult, latestPublishedResults } from '../../skills/autoskill/app/autoskill/published-case-results.mts';
import * as reporting from '../../skills/autoskill/app/autoskill/reporting.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';
import * as taskReports from '../../skills/autoskill/app/autoskill/task-reports.mts';
import * as taskWorkbook from '../../skills/autoskill/app/autoskill/task-workbook.mts';
import { loadWorkbook } from '../../skills/autoskill/app/autoskill/xlsx.mts';
import { openZip } from '../../skills/autoskill/app/autoskill/zip.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

interface MakeFormalUiCaseOptions {
  title?: string;
  module?: string;
  design_version?: number;
  feature_id?: string;
  scenario_id?: string;
  boundary_ids?: string[];
  equivalence_ids?: string[];
  out_of_scope?: boolean;
  steps?: string[];
  expected?: string;
}

function makeFormalUiCase(id: string, {
  title = '提交订单并校验应付金额',
  module = '订单结算',
  design_version = 2,
  feature_id = 'F-CHECKOUT',
  scenario_id = 'S-CHECKOUT-SUBMIT',
  boundary_ids = ['B-AMOUNT-MIN'],
  equivalence_ids = ['EQ-AMOUNT-VALID'],
  out_of_scope = false,
  steps = ['进入商品结算页填写收货地址', '点击「提交订单」按钮'],
  expected = '订单提交成功并显示应付金额 ¥99.00',
}: MakeFormalUiCaseOptions = {}) {
  const built = builder.ui_case(id, title, {
    start_url: '/checkout',
    actions: [{ action: 'click', locators: [{ by: 'css', value: '#submit-order' }] }],
    assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: '#amount' }], expected: '¥99.00', oracle: { source: 'explicit' } }],
  }, {
    module,
  });
  return {
    ...built,
    preconditions: '用户已登录且购物车中存在可结算商品',
    steps,
    expected,
    requirement_ids: ['REQ-ORDER-01'],
    extensions: {
      ...built.extensions,
      design_version,
      feature_id,
      scenario_id,
      covers: [scenario_id],
      boundary_ids,
      equivalence_ids,
      out_of_scope,
    },
  };
}

function buildSampleInventoryAndDesign() {
  return {
    inventory: {
      features: [
        {
          id: 'F-CHECKOUT',
          name: '订单结算提交',
          constraints: [{ name: 'amount', min: 1, max: 9999 }, { name: 'coupon_limit', value: 'unknown' }],
        },
        {
          id: 'F-REFUND',
          name: '售后退款申请',
        },
      ],
    },
    design: {
      features: [
        {
          id: 'F-CHECKOUT',
          name: '订单结算提交',
          scenarios: [
            { id: 'S-CHECKOUT-SUBMIT', name: '有效金额提交订单', type: 'happy_path' },
            { id: 'S-CHECKOUT-FAIL', name: '库存不足提交失败', type: 'error_handling' },
            { id: 'S-CHECKOUT-BLOCK', name: '无结算权限提交', type: 'permission' },
            { id: 'S-CHECKOUT-UNVER', name: '优惠券叠加提交', type: 'state_change' },
          ],
          boundaries: [{ id: 'B-AMOUNT-MIN', field: 'amount', point: 'min', value: 1 }],
          equivalence_classes: [{ id: 'EQ-AMOUNT-VALID', field: 'amount', type: 'valid', representative: 99 }],
        },
      ],
    },
    requirements: [{ id: 'REQ-ORDER-01', title: '订单结算金额核验' }],
    outOfScope: [{ target: 'F-REFUND', reason: '本期专项仅验证正向结算，退款排除在范围外' }],
  };
}

void test('仅有 status=Pass 而无独立断言/冷启回放证据时严禁计入断言与回放覆盖率，升版后旧证据标记过期', () => {
  const uiCase = makeFormalUiCase('TC-UI-001', { design_version: 2 });

  // 1. Bare Pass with static expected text and vague replay='pass', zero independent assertion records
  const barePassExec = {
    case_id: 'TC-UI-001',
    design_version: 2,
    status: 'Pass',
    replay: 'pass',
    detail: {
      steps: [{ text: '点击 提交订单', status: 'done' }],
    },
  };
  assert.equal(evaluateAssertionVerification(uiCase, barePassExec, 'pass'), false);
  const bareReplay = evaluateReplayEvidence(uiCase, 'pass', barePassExec);
  assert.equal(bareReplay.cold_replay, false);
  assert.equal(bareReplay.replay_verified, false);

  const bareEval = buildStructuredEvidence(uiCase, barePassExec, 'pass');
  assert.deepEqual(bareEval.structured, {
    case_id: 'TC-UI-001',
    design_version: 2,
    execution: 'unverified',
    actions_total: 1,
    actions_verified: 1,
    assertions_total: 1,
    assertions_passed: 0,
    cold_replay: false,
    evidence_complete: false,
  });

  const engineOnBarePass = evaluateCoverageEngine({
    ...buildSampleInventoryAndDesign(),
    cases: [uiCase],
    executions: [barePassExec],
    replays: { 'TC-UI-001': 'pass' },
  });
  assert.equal(engineOnBarePass.metrics.assertion_coverage, 0);
  assert.equal(engineOnBarePass.metrics.automated_replay_coverage, 0);
  assert.equal(engineOnBarePass.metrics.replay_coverage, 0);
  assert.equal(engineOnBarePass.pass_rate.passed, 0);
  assert.equal(engineOnBarePass.unverified.count, 1);

  // 2. Partial assertions passed (5/6) with execution='passed' -> assertion_verified=false, execution downgraded to unverified
  const partialExec = {
    case_id: 'TC-UI-001',
    design_version: 2,
    execution: 'passed',
    actions_total: 5,
    actions_verified: 5,
    assertions_total: 6,
    assertions_passed: 5,
    cold_replay: true,
  };
  const partialEval = buildStructuredEvidence(uiCase, partialExec);
  assert.equal(partialEval.assertion_verified, false);
  assert.equal(partialEval.structured.execution, 'unverified');
  assert.equal(partialEval.structured.cold_replay, false);
  assert.equal(partialEval.structured.evidence_complete, false);

  // 3. Complete 9-field structured evidence -> evidence_complete=true, cold_replay=true
  const completeExec = {
    case_id: 'TC-UI-001',
    design_version: 2,
    execution: 'passed',
    actions_total: 5,
    actions_verified: 5,
    assertions_total: 6,
    assertions_passed: 6,
    cold_replay: true,
  };
  const completeEval = buildStructuredEvidence(uiCase, completeExec);
  assert.deepEqual(completeEval.structured, {
    case_id: 'TC-UI-001',
    design_version: 2,
    execution: 'passed',
    actions_total: 5,
    actions_verified: 5,
    assertions_total: 6,
    assertions_passed: 6,
    cold_replay: true,
    evidence_complete: true,
  });

  // 4. Upgraded case design_version (3 > 2) invalidates stale v2 evidence
  const upgradedCase = { ...uiCase, design_version: 3 };
  const staleEval = buildStructuredEvidence(upgradedCase, completeExec);
  assert.equal(staleEval.stale_evidence, true);
  assert.equal(staleEval.assertion_verified, false);
  assert.equal(staleEval.structured.execution, 'unverified');
  assert.equal(staleEval.structured.cold_replay, false);
  assert.equal(staleEval.structured.evidence_complete, false);
});

void test('已入库用例修改定义导致 case_content_hash 变化时，旧执行结果被标记为 stale_evidence', () => withTempWorkspace(async (root) => {
  const projectId = 'hash-guard-proj';
  projects.createProject('哈希防伪项目', 'https://guard.example.test', '电商', projectId, root);
  const initialCase = makeFormalUiCase('TC-UI-001', { expected: '显示旧版金额 ¥88.00' });
  projects.saveCases(projectId, [initialCase], {
    requirementRecords: [{ id: 'REQ-ORDER-01', module: '订单结算', title: '结算校验', source: 'spec' }],
    root,
  });
  const savedV1 = projects.getCase(projectId, 'TC-UI-001', root);
  const hashV1 = sha256(Buffer.from(stableJson(savedV1), 'utf8'));

  db.execute(
    `INSERT INTO runs (id, project_id, status, engine, trigger, total, done, passed, failed, blocked, created_at, started_at, finished_at)
     VALUES (?, ?, 'Pass', 'playwright', 'cold_replay', 1, 1, 1, 0, 0, '2026-12-12T01:00:00Z', '2026-12-12T01:00:01Z', '2026-12-12T01:00:05Z')`,
    ['run-v1', projectId],
    root,
  );
  db.execute(
    `INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, started_at, case_revision, case_content_hash, detail)
     VALUES (?, ?, 'TC-UI-001', ?, 'ui', 'playwright', 'Pass', '2026-12-12T01:00:02Z', ?, ?, ?)`,
    [
      'run-v1',
      projectId,
      savedV1.title,
      savedV1.revision,
      hashV1,
      JSON.stringify({
        cold_replay: true,
        steps: [{ text: '点击 提交订单', status: 'done' }],
        assertions: [{ name: '金额断言', passed: true, expected: '¥88.00', actual: '¥88.00' }],
      }),
    ],
    root,
  );

  const beforeUpgrade = latestPublishedResults(projectId, [savedV1], root);
  assert.equal(beforeUpgrade['TC-UI-001']?.stale_evidence, false);

  // Modify the case definition in SQLite so content hash & revision advance
  const modified = { ...savedV1, expected: '显示新版金额 ¥99.00' };
  projects.saveCases(projectId, [modified], {
    expectedHashes: { 'TC-UI-001': hashV1 },
    requirementRecords: [{ id: 'REQ-ORDER-01', module: '订单结算', title: '结算校验', source: 'spec' }],
    root,
  });
  const savedV2 = projects.getCase(projectId, 'TC-UI-001', root);
  const afterUpgrade = latestPublishedResults(projectId, [savedV2], root);
  const staleRow = afterUpgrade['TC-UI-001'];
  assert.equal(staleRow?.stale_evidence, true);

  const evAfterUpgrade = buildStructuredEvidence(savedV2, staleRow);
  assert.equal(evAfterUpgrade.stale_evidence, true);
  assert.equal(evAfterUpgrade.structured.execution, 'unverified');
  assert.equal(evAfterUpgrade.structured.evidence_complete, false);
  const server = await startTestServer(root);
  try {
    const { json } = await server.request('/api/projects/' + projectId + '/coverage/matrix');
    const matrix = json as { summary: { passed_count: number; unverified_count: number } };
    assert.equal(matrix.summary.passed_count, 0);
    assert.equal(matrix.summary.unverified_count, 1);
  } finally {
    await server.close();
  }
}));

void test('分母为 0 或未知时八维覆盖率全部返回 null，严禁伪造 1 或 100%', () => {
  const emptyReport = evaluateCoverageEngine({});
  assert.equal(EIGHT_METRIC_KEYS.length, 8);
  for (const key of EIGHT_METRIC_KEYS) {
    const metricKey = key as keyof typeof emptyReport.metrics;
    const detailKey = key as keyof typeof emptyReport.metric_details;
    assert.equal(emptyReport.metrics[metricKey], null, `${key} 应为 null`);
    assert.equal(emptyReport.metric_details[detailKey].rate, null, `${key}.rate 应为 null`);
    assert.equal(emptyReport.metric_details[detailKey].percentage, null, `${key}.percentage 应为 null`);
    assert.equal(emptyReport.metric_details[detailKey].unknown, true, `${key}.unknown 应为 true`);
  }
  assert.equal(emptyReport.metrics.replay_coverage, null);
  assert.equal(emptyReport.pass_rate.rate, null);

  const allExcludedLegacy = coverage.evaluate(
    {
      features: [
        {
          id: 'F-ONLY',
          name: '唯一功能',
          scenarios: [{ id: 'S-ONLY', name: '唯一场景', type: '正常' }],
        },
      ],
      cases: [
        {
          id: 'TC-ONLY-1',
          title: '排除范围内用例',
          covers: ['S-ONLY'],
        },
      ],
    },
    {
      outOfScope: [{ target: 'F-ONLY', reason: '全部排除在本次范围之外' }],
    },
  );
  assert.equal(allExcludedLegacy.feature_coverage, null);
  assert.equal(allExcludedLegacy.scenario_coverage, null);
});

void test('失败用例计入执行覆盖率但不计入通过率，受阻/未知/未验证/排除项独立统计', () => {
  const base = buildSampleInventoryAndDesign();
  const cPass = makeFormalUiCase('TC-PASS-1', { title: '有效金额提交成功' });
  const cFail = makeFormalUiCase('TC-FAIL-1', {
    title: '库存不足提示校验',
    scenario_id: 'S-CHECKOUT-FAIL',
    boundary_ids: [],
    equivalence_ids: [],
  });
  const cBlocked = makeFormalUiCase('TC-BLOCK-1', {
    title: '无权限拦截校验',
    scenario_id: 'S-CHECKOUT-BLOCK',
    boundary_ids: [],
    equivalence_ids: [],
  });
  const cUnverified = makeFormalUiCase('TC-UNVER-1', {
    title: '优惠券叠加金额校验',
    scenario_id: 'S-CHECKOUT-UNVER',
    boundary_ids: [],
    equivalence_ids: [],
  });
  const cExcluded = makeFormalUiCase('TC-OOS-1', {
    title: '售后退款排除用例',
    feature_id: 'F-REFUND',
    out_of_scope: true,
  });

  const report = evaluateCoverageEngine({
    ...base,
    cases: [cPass, cFail, cBlocked, cUnverified, cExcluded],
    executions: [
      {
        case_id: 'TC-PASS-1',
        design_version: 2,
        execution: 'passed',
        actions_total: 2,
        actions_verified: 2,
        assertions_total: 1,
        assertions_passed: 1,
        cold_replay: true,
      },
      {
        case_id: 'TC-FAIL-1',
        design_version: 2,
        execution: 'failed',
        actions_total: 2,
        actions_verified: 2,
        assertions_total: 1,
        assertions_passed: 0,
        cold_replay: false,
      },
      {
        case_id: 'TC-BLOCK-1',
        design_version: 2,
        execution: 'blocked',
        reason: '403 账号无结算权限',
      },
      {
        case_id: 'TC-UNVER-1',
        design_version: 2,
        status: 'Pass',
        detail: { steps: [{ text: '点击 提交', status: 'done' }] },
      },
    ],
  });

  // 4 in-scope cases: TC-PASS-1 (passed) + TC-FAIL-1 (failed) count as executed (2/4 = 0.5)
  assert.equal(report.metric_details.execution_coverage.numerator, 2);
  assert.equal(report.metric_details.execution_coverage.denominator, 4);
  assert.equal(report.metrics.execution_coverage, 0.5);

  // Failed case NEVER counts in pass_rate numerator: 1 passed / 2 judged = 0.5
  assert.equal(report.pass_rate.passed, 1);
  assert.equal(report.pass_rate.failed, 1);
  assert.equal(report.pass_rate.judged, 2);
  assert.equal(report.pass_rate.rate, 0.5);

  // Blocked, unverified, unknown_scope, and excluded are tracked independently
  assert.equal(report.blocked.count, 1);
  assert.equal(report.unverified.count, 1);
  assert.ok(report.unknown_scope.count >= 1);
  assert.ok(report.excluded.count >= 2); // F-REFUND + TC-OOS-1
});

void test('正式 14 列 Excel 仅包含 概览/功能测试用例 双 Sheet，长文本直留主表，无编号映射冲突检测与内存证据门禁生效', () => withTempWorkspace(async (root) => {
  const apiServer = await startHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"amount":"¥99.00","ok":true}');
  });
  const baseUrl = apiServer.url;

  try {
    const projectId = 'workbook-gate-proj';
    projects.createProject('正式报告门禁项目', baseUrl, '电商', projectId, root);

    const cVerified = {
      ...builder.api_case('TC-API-001', '有效订单结算通过', 'GET', '/api/checkout', { status: 200, body_contains: ['¥99.00'] }, {
        module: '订单结算',
      }),
      preconditions: '订单服务正常在线且存在有效待结算订单',
      steps: ['向订单结算接口发起订单金额查询请求'],
      expected: '接口返回 HTTP 200 且响应包含应付金额 ¥99.00',
      requirement_ids: ['REQ-ORDER-01'],
      extensions: {
        design_version: 2,
        feature_id: 'F-CHECKOUT',
        scenario_id: 'S-CHECKOUT-SUBMIT',
        covers: ['S-CHECKOUT-SUBMIT'],
      },
    };
    const cFakePass = makeFormalUiCase('TC-UI-002', { title: '无断言执行记录用例' });
    const cNotRun = makeFormalUiCase('TC-UI-003', { title: '尚未执行的结算用例' });

    projects.saveCases(projectId, [cVerified, cFakePass, cNotRun], {
      requirementRecords: [{ id: 'REQ-ORDER-01', module: '订单结算', title: '订单结算规则', source: 'spec' }],
      root,
    });

    // Execute real cold-start run for TC-API-001
    const [realRun] = await queueFlow(projectId, ['TC-API-001'], 'playwright', { mode: 'api', headed: false });
    assert.ok(realRun);
    db.execute("UPDATE runs SET trigger = 'cold_replay' WHERE id = ?", [realRun.id], root);
    await runner.execute(realRun.id);

    // Also record a separate run for TC-UI-002 with valid frozen input manifest & hash, status='Pass', but ZERO assertion records!
    const saved2 = projects.getCase(projectId, 'TC-UI-002', root);
    const [fakeRun] = await queueFlow(projectId, ['TC-UI-002'], 'playwright', { headed: false });
    assert.ok(fakeRun);
    const ui2ScopeHash = executionInputs.capture(projectId, ['TC-UI-002'], 'playwright', { persist: false, root }).scope_hashes['TC-UI-002'];
    const run2Row = db.one('SELECT input_hash FROM runs WHERE id = ?', [fakeRun.id], root);
    assert.ok(run2Row);
    db.execute(
      "UPDATE runs SET status = 'Pass', done = 1, passed = 1, started_at = '2026-12-12T02:00:01Z', finished_at = '2026-12-12T02:00:05Z' WHERE id = ?",
      [fakeRun.id],
      root,
    );
    db.execute(
      `INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, actual, started_at, case_revision, case_content_hash, input_hash, detail)
       VALUES (?, ?, 'TC-UI-002', ?, 'ui', 'playwright', 'Pass', '仅执行完成无断言', '2026-12-12T02:00:03Z', ?, ?, ?, ?)`,
      [
        fakeRun.id,
        projectId,
        saved2.title,
        saved2.revision,
        executionInputs.contentHash(saved2),
        run2Row.input_hash,
        JSON.stringify({ case_scope_hash: ui2ScopeHash, steps: [{ text: '点击 提交订单', status: 'done' }] }),
      ],
      root,
    );

  const snapshot = taskReportData.projectDeliverySnapshot(projectId, { includeCandidates: false, root });
  const xlsxPath = join(root, 'formal-report.xlsx');
  const receipt = reporting.writeTask(snapshot, xlsxPath);
  assert.equal(receipt.cases, 3);
  assert.equal(receipt.validation.case_rows, 3);

  // Unpack real .xlsx ZIP archive to verify OOXML workbook manifest has strictly 2 sheets
  const zip = openZip(readFileSync(xlsxPath));
  const workbookXml = zip.readText('xl/workbook.xml');
  const xmlSheetNames = [...workbookXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(xmlSheetNames, ['概览', '功能测试用例']);

  const wb = loadWorkbook(xlsxPath);
  assert.deepEqual(wb.sheetnames, ['概览', '功能测试用例']);
  assert.equal(wb.active?.title, '概览');
  const mainSheet = wb.getSheet('功能测试用例');
  assert.equal(mainSheet.max_column, 14);
  assert.deepEqual(mainSheet.row(1).slice(0, 14).map((c) => c.value), taskWorkbook.HEADERS);

  // Extract original case_id from col 1 comment / col 13 remarks (no 编号映射 sheet)
  const conclusionsByCaseId = new Map<string, string>();
  for (let rowNum = 2; rowNum <= mainSheet.max_row; rowNum += 1) {
    const displayId = String(mainSheet.cell(rowNum, 1).value ?? '').trim();
    if (!displayId) continue;
    const commentText = String(mainSheet.cell(rowNum, 1).comment?.text ?? '');
    const remarksText = String(mainSheet.cell(rowNum, 13).value ?? '');
    const orig = /原始用例标识：([^\r\n]+)/.exec(commentText)?.[1]?.trim()
      ?? /原始标识：([^；;\r\n]+)/.exec(remarksText)?.[1]?.trim();
    if (!orig) continue;
    conclusionsByCaseId.set(orig, String(mainSheet.cell(rowNum, 10).value ?? ''));
  }
  assert.equal(conclusionsByCaseId.get('TC-API-001'), '通过');
  assert.equal(conclusionsByCaseId.get('TC-UI-002'), '未验证');
  assert.equal(conclusionsByCaseId.get('TC-UI-003'), '未执行');

  // Regression (a): Long steps & expected prose stay directly inline in 功能测试用例 with zero dangling companion-sheet pointers
  const longDetail = '长步骤校验明细'.repeat(160);
  const longSnap = structuredClone(snapshot);
  const longCase = longSnap.cases[2];
  assert.ok(longCase);
  longCase.definition.steps = [`进入商品结算页核对字段：${longDetail}`, '点击「提交订单」按钮'];
  longCase.definition.expected = [`订单金额与说明完整展示：${longDetail}`];
  const longXlsxPath = join(root, 'long-text-inline.xlsx');
  reporting.writeTask(longSnap, longXlsxPath);
  const longWb = loadWorkbook(longXlsxPath);
  try {
    assert.deepEqual(longWb.sheetnames, ['概览', '功能测试用例']);
    const longMain = longWb.getSheet('功能测试用例');
    let sawLongStep = false;
    let sawLongExpected = false;
    for (let r = 2; r <= longMain.max_row; r += 1) {
      const stepsVal = String(longMain.cell(r, 6).value ?? '');
      const expectedVal = String(longMain.cell(r, 7).value ?? '');
      assert.doesNotMatch(stepsVal, /全文见[「『]长文本[」』]|按[「『]测试数据[」』]/);
      assert.doesNotMatch(expectedVal, /全文见[「『]长文本[」』]|按[「『]测试数据[」』]/);
      if (stepsVal.includes(longDetail)) sawLongStep = true;
      if (expectedVal.includes(longDetail)) sawLongExpected = true;
    }
    assert.equal(sawLongStep, true, '长步骤正文必须直接保留在 功能测试用例');
    assert.equal(sawLongExpected, true, '长预期正文必须直接保留在 功能测试用例');

    // Regression (b): Manual edit conflict detection works 100% via col 1 comment / col 13 remarks with NO 编号映射 sheet
    let editedRowNum = 0;
    for (let r = 2; r <= longMain.max_row; r += 1) {
      if (String(longMain.cell(r, 1).comment?.text ?? '').includes('TC-UI-003')) {
        editedRowNum = r;
        break;
      }
    }
    assert.ok(editedRowNum >= 2);
    longMain.cell(editedRowNum, 7).value = '人工修改后的预期金额 ¥100.00';
    const editedPath = join(root, 'manual-edited.xlsx');
    await longWb.save(editedPath);
    const diff = compareWorkbooks(editedPath, xlsxPath);
    assert.equal(diff.modified, true);
    assert.equal(diff.manual_edits, true);
    assert.ok(diff.diff_details.edited.some((e) => e.original_id === 'TC-UI-003'));
  } finally {
    longWb.close();
  }
  wb.close();

  // Quality Gate 1: Reject 未分组 business cases
  const ungroupedSnap = structuredClone(snapshot);
  const ungroupedCase = ungroupedSnap.cases[0];
  assert.ok(ungroupedCase);
  ungroupedCase.definition.module = '未分组';
  ungroupedCase.definition.requirement_ids = [];
  ungroupedCase.resolved_module = '';
  assert.throws(() => reporting.writeTask(ungroupedSnap, join(root, 'bad-ungrouped.xlsx')), /未分组/);

  // Quality Gate 2: Reject 待确认 / TBD / TODO steps or missing expected
  const tbdSnap = structuredClone(snapshot);
  const tbdCase = tbdSnap.cases[0];
  assert.ok(tbdCase);
  tbdCase.definition.steps = ['进入结算页', '待确认：补充优惠券规则 TBD'];
  assert.throws(() => reporting.writeTask(tbdSnap, join(root, 'bad-tbd.xlsx')), /待确认|TBD|TODO/);

  // Quality Gate 3: Reject raw browser automation instructions in formal functional steps
  for (const rawCmd of ['click @e1', "locator('css=#submit')", 'wait_ai_idle', "page.goto('https://example.com')"]) {
    const rawSnap = structuredClone(snapshot);
    const rawCase = rawSnap.cases[0];
    assert.ok(rawCase);
    rawCase.definition.steps = ['进入订单结算页面', rawCmd];
    assert.throws(() => reporting.writeTask(rawSnap, join(root, 'bad-raw.xlsx')), /原始浏览器自动化|裸自动化指令/);
  }

  // Quality Gate 4: Reject forcing 通过 on unexecuted or assertionless cases
  const forcedPassSnap = structuredClone(snapshot);
  const forcedCase = forcedPassSnap.cases[1];
  assert.ok(forcedCase);
  forcedCase.force_pass = true;
  assert.throws(() => reporting.writeTask(forcedPassSnap, join(root, 'bad-pass.xlsx')), /未执行或缺少独立断言证据/);
  } finally {
    await apiServer.close();
  }
}));

void test('真实无头 Chromium 打开 Dashboard 原版总览与 Coverage/Cases/Runs 验证覆盖率及顶栏回放设置', browserTest, () => withTempWorkspace(async (root) => {
  const projectId = 'dsh-ui-proj';
  projects.createProject('DSH 简洁工作台项目', 'https://dsh.example.test', '电商', projectId, root);
  const c1 = makeFormalUiCase('TC-UI-001', { title: '订单提交校验' });
  const c2 = makeFormalUiCase('TC-UI-002', { title: '库存扣减校验' });
  projects.saveCases(projectId, [c1, c2], {
    requirementRecords: [{ id: 'REQ-ORDER-01', module: '订单结算', title: '结算校验', source: 'spec' }],
    root,
  });

  // Record 1 bare Pass (unverified) and 1 Blocked run so Dashboard renders真实 counts &未知 metrics
  // Derive timestamps within the current dashboard window (just before now) to avoid date-window drift
  const runBaseMs = Date.now() - 60_000;
  const isoAt = (offsetMs: number): string => new Date(runBaseMs + offsetMs).toISOString();
  db.execute(
    `INSERT INTO runs (id, project_id, status, engine, trigger, total, done, passed, failed, blocked, created_at, started_at, finished_at)
     VALUES ('run-ui-1', ?, 'Blocked', 'playwright', 'manual', 2, 2, 1, 0, 1, ?, ?, ?)`,
    [projectId, isoAt(0), isoAt(1_000), isoAt(5_000)],
    root,
  );
  db.execute(
    `INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, started_at, detail)
     VALUES ('run-ui-1', ?, 'TC-UI-001', '订单提交校验', 'ui', 'playwright', 'Pass', ?, '{}'),
            ('run-ui-1', ?, 'TC-UI-002', '库存扣减校验', 'ui', 'playwright', 'Blocked', ?, '{"reason":"缺少测试账号凭据"}')`,
    [projectId, isoAt(2_000), projectId, isoAt(3_000)],
    root,
  );

  const server = await startTestServer(root);
  const browser = await chromium.launch({ executablePath, headless: true, args: [...QUIET_CHROME_ARGS] });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(toBrowserLoopbackUrl(server.baseUrl));
    await page.locator('[aria-label="汇总指标"]').waitFor({ state: 'visible' });

    const overviewText = (await page.locator('#view').textContent()) ?? '';
    assert.ok(overviewText.includes('总览'), overviewText);
    assert.ok(overviewText.includes('最近一批通过率'), overviewText);
    assert.ok(overviewText.includes('用例总数'), overviewText);
    assert.ok(overviewText.includes('执行趋势'), overviewText);
    assert.ok(overviewText.includes('失败用例'), overviewText);
    assert.ok(overviewText.includes('最近执行'), overviewText);

    // Verify shell.js top bar 回放设置 compatibility remains intact
    await page.getByTitle('回放设置', { exact: true }).click();
    assert.equal(await page.getByLabel('回放方式').isVisible(), true);
    await page.keyboard.press('Escape');

    // Navigate to Coverage page and verify 8 dimensions + 未知 + zero fabricated 100% + 受阻/未验证
    await page.evaluate(() => {
      (globalThis as unknown as { location: { hash: string } }).location.hash = '#coverage';
    });
    await page.locator('[aria-label="8 项覆盖率指标"]').waitFor({ state: 'visible', timeout: 5000 });
    const covMetricsText = (await page.locator('[aria-label="8 项覆盖率指标"]').textContent()) ?? '';
    assert.ok(covMetricsText.includes('未知'), covMetricsText);
    assert.ok(!covMetricsText.includes('100%'), `0 分母严禁显示 100%: ${covMetricsText}`);
    const covPageText = (await page.locator('#view').textContent()) ?? '';
    assert.ok(covPageText.includes('自动化回放覆盖率'), covPageText);
    assert.ok(covPageText.includes('受阻'), covPageText);
    assert.ok(covPageText.includes('未验证'), covPageText);

    // Navigate to Cases page and verify 8-dimension strip & case verdicts
    await page.evaluate(() => {
      (globalThis as unknown as { location: { hash: string } }).location.hash = '#cases';
    });
    await page.locator(`[data-project-card="${projectId}"]`).waitFor({ state: 'visible', timeout: 5000 });
    const casesText = (await page.locator(`[data-project-card="${projectId}"]`).textContent()) ?? '';
    assert.ok(casesText.includes('证据完整'), casesText);

    // Navigate to Run detail page and verify independent 未验证 & 受阻 stats + report controls
    await page.evaluate(() => {
      (globalThis as unknown as { location: { hash: string } }).location.hash = '#runs/run-ui-1';
    });
    await page.locator('.run-summary').waitFor({ state: 'visible', timeout: 5000 });
    const runText = (await page.locator('#view').textContent()) ?? '';
    assert.ok(runText.includes('未验证'), runText);
    assert.ok(runText.includes('受阻'), runText);
    assert.ok(runText.includes('导出 14 列 Excel'), runText);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
  }
}));

void test('计划行 TC-001 (kind=scenario) 绑定已发布用例 TC-UI-002 时按绑定哈希比对，不误判过期且严格拦截真实篡改', () => {
  const publishedUiCase = makeFormalUiCase('TC-UI-002', {
    title: '登录后首页显示用户编号',
    module: '首页',
    design_version: 1,
    steps: ['刷新首页'],
    expected: '页面显示用户编号 123',
  });
  const boundHash = executionInputs.contentHash(publishedUiCase);

  const planRowDefinition = {
    id: 'TC-001',
    kind: 'scenario',
    title: '登录后首页显示用户编号',
    module: '首页',
    priority: 'P1',
    steps: ['刷新首页'],
    expected: ['页面显示用户编号 123'],
  };

  const replayResultRow = {
    id: 101,
    run_id: 'run-plan-bind-1',
    case_id: 'TC-UI-002',
    status: 'Pass',
    case_revision: 1,
    case_content_hash: boundHash,
    detail: {
      case_id: 'TC-UI-002',
      design_version: 1,
      execution: 'passed',
      business_status: 'Pass',
      business_verified: true,
      actions_total: 1,
      actions_verified: 1,
      assertions_total: 1,
      assertions_passed: 1,
      cold_replay: true,
      evidence_complete: true,
      stability_grade: 'Verified',
      repetition_index: 1,
      worker_started_at: 1,
    },
  };

  // 1. Plan row carrying candidate_hash / expected_case_content_hash matches TC-UI-002 hash -> NOT stale
  const boundPlanItem = {
    ...planRowDefinition,
    candidate_hash: boundHash,
    bound_case_id: 'TC-UI-002',
  };
  assert.equal(isStalePublishedResult(boundPlanItem, replayResultRow), false);
  const boundEval = buildStructuredEvidence(boundPlanItem, replayResultRow);
  assert.equal(boundEval.stale_evidence, false);
  assert.equal(boundEval.structured.case_id, 'TC-001');
  assert.equal(boundEval.structured.execution, 'passed');
  assert.equal(boundEval.structured.cold_replay, true);
  assert.equal(boundEval.structured.evidence_complete, true);

  // 2. Plan row kind='scenario' without explicit hash bound to TC-UI-002 does NOT hash scenario row itself
  assert.equal(isStalePublishedResult(planRowDefinition, replayResultRow), false);
  const scenarioEval = buildStructuredEvidence(planRowDefinition, replayResultRow);
  assert.equal(scenarioEval.stale_evidence, false);
  assert.equal(scenarioEval.structured.execution, 'passed');

  // 3. Re-recorded plan bindings (first attempt failed with old candidate hash, second attempt passed with new candidate hash)
  //    must group into a single logical case TC-001 and conclude Pass
  const failedAttemptResult = {
    ...replayResultRow,
    id: 100,
    run_id: 'run-plan-bind-0',
    status: 'Fail',
    case_content_hash: 'old_candidate_hash_000',
    detail: { ...replayResultRow.detail, execution: 'failed', business_status: 'Fail', assertions_passed: 0, cold_replay: false, evidence_complete: false },
  };
  const logical = taskReportData.logicalCases({
    schema: 1,
    kind: 'project',
    task_id: 'offline',
    project_id: 'offline',
    project: { id: 'offline', name: 'offline', base_url: '', start_url: '' },
    title: 'offline',
    status: 'done',
    run_ids: ['run-plan-bind-0', 'run-plan-bind-1'],
    results: [],
    notes: [],
    metadata: {},
    cases: [
      {
        definition: { ...planRowDefinition, expected_case_content_hash: 'old_candidate_hash_000' },
        case_id: 'TC-UI-001',
        run_id: 'run-plan-bind-0',
        result: failedAttemptResult,
        evidence_valid: true,
      },
      {
        definition: { ...planRowDefinition, expected_case_content_hash: boundHash },
        case_id: 'TC-UI-002',
        run_id: 'run-plan-bind-1',
        result: replayResultRow,
        evidence_valid: true,
      },
    ],
  });
  assert.equal(logical.length, 1);
  const firstLogical = logical[0];
  assert.ok(firstLogical);
  assert.equal(firstLogical.status, 'Pass');
  assert.equal(firstLogical.conclusion_status, 'Pass');
  assert.equal(firstLogical.has_historical_failure, true);
  const ev = firstLogical.structured_evidence as { evidence_complete?: boolean } | undefined;
  assert.equal(ev?.evidence_complete, true);

  // 4. Modified real case definition (or updated expected_case_content_hash mismatching old result hash) MUST still be intercepted as stale
  const modifiedPublishedCase = { ...publishedUiCase, expected: '页面显示用户编号 999' };
  const modifiedHash = executionInputs.contentHash(modifiedPublishedCase);
  assert.notEqual(modifiedHash, boundHash);
  assert.equal(isStalePublishedResult(modifiedPublishedCase, replayResultRow), true);
  assert.equal(isStalePublishedResult({ ...planRowDefinition, expected_case_content_hash: modifiedHash }, replayResultRow), true);

  const staleRealEval = buildStructuredEvidence(modifiedPublishedCase, replayResultRow);
  assert.equal(staleRealEval.stale_evidence, true);
  assert.equal(staleRealEval.structured.execution, 'unverified');
  assert.equal(staleRealEval.structured.cold_replay, false);
  assert.equal(staleRealEval.structured.evidence_complete, false);
});

void test('精确兼容 Agent 06 runner.mjs 12 字段 detail（无 UI 动作的 API 用例与 Flow 后置验证混合用例）', () => {
  // 1. API case with empty rule placeholders (header_contains: {}) + status + body_contains + json_equals (3 actual checks)
  const apiCase = {
    ...builder.api_case(
      'TC-API-101',
      '查询订单详情接口',
      'GET',
      '/api/orders/101',
      {
        status: 200,
        header_contains: {},
        body_contains: ['ORD-101'],
        json_equals: { '/status': 'PAID' },
      },
      { module: '订单接口' },
    ),
    preconditions: '订单 ORD-101 已支付落库',
    steps: ['调用订单详情查询接口获取订单状态'],
    expected: '返回 HTTP 200，状态字段为 PAID 且正文包含 ORD-101',
    requirement_ids: ['REQ-ORDER-01'],
  };
  const apiHash = executionInputs.contentHash(apiCase);
  const apiResultRow = {
    case_id: 'TC-API-101',
    status: 'Pass',
    case_content_hash: apiHash,
    detail: {
      case_id: 'TC-API-101',
      design_version: 1,
      execution: 'passed',
      business_status: 'Pass',
      business_verified: true,
      actions_total: 1,
      actions_verified: 1,
      assertions_total: 3,
      assertions_passed: 3,
      cold_replay: true,
      cold_replay_status: 'passed',
      evidence_complete: true,
      stability_grade: 'Verified',
      repetition_index: 1,
      worker_started_at: 2,
      request: { method: 'GET', url: 'https://api.example.test/api/orders/101' },
      response: { status: 200 },
      assertions: [
        { name: '状态码', passed: true, expected: 200, actual: 200 },
        { name: '响应内容包含', passed: true, expected: 'ORD-101', actual: '已包含' },
        { name: '字段 /status', passed: true, expected: 'PAID', actual: 'PAID' },
      ],
    },
  };

  assert.equal(evaluateAssertionVerification(apiCase, apiResultRow), true);
  assert.equal(evaluateAssertionVerification(apiCase, apiResultRow.detail), true);
  const apiEval = buildStructuredEvidence(apiCase, apiResultRow);
  assert.deepEqual(apiEval.structured, {
    case_id: 'TC-API-101',
    design_version: 1,
    execution: 'passed',
    actions_total: 1,
    actions_verified: 1,
    assertions_total: 3,
    assertions_passed: 3,
    cold_replay: true,
    evidence_complete: true,
  });

  // 2. API evidence with 0 UI actions (actions_total: 0, actions_verified: 0) and verified HTTP assertions
  const zeroUiActionApiEval = buildStructuredEvidence(apiCase, {
    ...apiResultRow,
    detail: { ...apiResultRow.detail, actions_total: 0, actions_verified: 0 },
  });
  assert.equal(zeroUiActionApiEval.structured.execution, 'passed');
  assert.equal(zeroUiActionApiEval.structured.cold_replay, true);
  assert.equal(zeroUiActionApiEval.structured.evidence_complete, true);

  // 3. Flow mixed UI -> API postcondition case with 12-field runner detail
  const flowUiCase = {
    ...makeFormalUiCase('TC-FLOW-201', { title: '创建订单并经接口后置核验落库', design_version: 1 }),
    extensions: {
      ...makeFormalUiCase('TC-FLOW-201', { design_version: 1 }).extensions,
      postconditions: ['TC-API-101'],
    },
  };
  const flowHash = executionInputs.contentHash(flowUiCase);
  const flowResultRow = {
    case_id: 'TC-FLOW-201',
    status: 'Pass',
    case_content_hash: flowHash,
    detail: {
      case_id: 'TC-FLOW-201',
      design_version: 1,
      execution: 'passed',
      business_status: 'Pass',
      business_verified: true,
      actions_total: 1,
      actions_verified: 1,
      assertions_total: 2,
      assertions_passed: 2,
      cold_replay: true,
      cold_replay_status: 'passed',
      evidence_complete: true,
      stability_grade: 'Verified',
      repetition_index: 1,
      worker_started_at: 3,
      postcondition_results: [apiResultRow],
    },
  };
  const flowEval = buildStructuredEvidence(flowUiCase, flowResultRow);
  assert.equal(flowEval.structured.execution, 'passed');
  assert.equal(flowEval.structured.assertions_total, 2);
  assert.equal(flowEval.structured.assertions_passed, 2);
  assert.equal(flowEval.structured.cold_replay, true);
  assert.equal(flowEval.structured.evidence_complete, true);
});

void test('first publication preserves pending cases, reads nested bindings and isolates other tasks', () => withTempWorkspace(async root => {
  const server = await startTestServer(root);
  try {
    const project = 'publish-partial';
    projects.createProject('Orders', 'https://example.test', '', project, root);
    const scenarios = [1, 2].map(i => ({
      feature_id: 'F' + i, scenario_id: 'S' + i, type: '正常', expected: '显示' + i,
    }));
    const cases = scenarios.map((item, i) => ({ ...item, title: '查询' + i, case_id: 'PLAN-' + i, steps: ['查询'] }));
    const plan = handleDesignAppend(project, {
      features: scenarios.map(({ feature_id }) => ({ feature_id, kind: 'display' })), scenarios, cases,
    }, 'first');
    const baseAsset = makeFormalUiCase('TC-UI-001');
    const automation = (baseAsset.extensions as Record<string, unknown>).automation;
    const asset = {
      ...baseAsset,
      extensions: {
        automation,
        design_binding: {
          task_id: 'first',
          case_id: 'PLAN-0',
          design_hash: plan.design_hash,
          feature_id: 'F1',
          scenario_id: 'S1',
        },
      },
    };
    const other = structuredClone(asset);
    other.id = 'TC-UI-002';
    other.title = '其他任务的用例';
    other.extensions.design_binding.task_id = 'second';
    projects.saveCases(project, [asset, other], {
      requirementRecords: [{ id: 'REQ-ORDER-01', module: '订单结算', title: '结算校验', source: 'spec' }], root,
    });
    const { json } = await server.request('/api/projects/' + project + '/coverage/matrix?session=first');
    const result = json as {
      summary: { not_run_count: number; executed_count: number; unknown_scope_count: number };
      gaps: { items: Array<{ category: string }> };
    };
    assert.equal(result.summary.not_run_count, 2);
    assert.equal(result.summary.executed_count, 0);
    assert.equal(result.summary.unknown_scope_count, 0);
    assert.equal(result.gaps.items.filter((g) => g.category === 'missing_scenario').length, 0);
  } finally {
    await server.close();
  }
}));

void test('旧 ready receipt.json 缺少 workbook_layout 时，taskReports.retry 自动失效缓存并重渲为双 Sheet', () => withTempWorkspace(async (root) => {
  const projectId = 'legacy-cache-proj';
  projects.createProject('旧缓存失效项目', 'https://legacy.example.test', '电商', projectId, root);
  const c1 = makeFormalUiCase('TC-UI-LEGACY', { title: '旧缓存重渲用例' }) as unknown as Parameters<typeof taskReports.forRecording>[2][number];
  const initial = taskReports.forRecording(projectId, { started_at: '2026-12-21T00:00:00Z' }, [c1], { root });
  assert.equal(initial.status, 'ready');
  assert.equal(initial.workbook_layout, 'dual-sheet-v1');

  const reportFolder = taskReports._folder(initial.report_id, root);
  const receiptPath = join(reportFolder, 'receipt.json');
  const legacyReceipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
  delete legacyReceipt.workbook_layout;
  writeFileSync(receiptPath, JSON.stringify(legacyReceipt, null, 2), 'utf8');

  const excelPath = join(reportFolder, String(initial.excel ?? '').split(/[\\/]/).pop() ?? '');
  assert.ok(existsSync(excelPath));
  const staleWb = loadWorkbook(excelPath);
  staleWb.create_sheet('覆盖率矩阵');
  await staleWb.save(excelPath);
  staleWb.close();
  assert.equal(loadWorkbook(excelPath).sheetnames.includes('覆盖率矩阵'), true);

  const refreshed = taskReports.retry(initial.report_id, { root });
  assert.equal(refreshed.status, 'ready');
  assert.equal(refreshed.workbook_layout, 'dual-sheet-v1');
  const savedReceipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
  assert.equal(savedReceipt.workbook_layout, 'dual-sheet-v1');

  const refreshedWb = loadWorkbook(excelPath);
  try {
    assert.deepEqual(refreshedWb.sheetnames, ['概览', '功能测试用例']);
    assert.equal(refreshedWb.active?.title, '概览');
  } finally {
    refreshedWb.close();
  }
}));
