import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as dataRefs from '../skills/autoskill/app/autoskill/data-refs.mjs';
import * as db from '../skills/autoskill/app/autoskill/database.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as hostBindings from '../skills/autoskill/app/autoskill/host-bindings.mjs';
import * as hostContext from '../skills/autoskill/app/autoskill/host-context.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as reportLocations from '../skills/autoskill/app/autoskill/report-locations.mjs';
import * as taskBugs from '../skills/autoskill/app/autoskill/task-bugs.mjs';
import * as taskMarkdown from '../skills/autoskill/app/autoskill/task-markdown.mjs';
import * as taskReportData from '../skills/autoskill/app/autoskill/task-report-data.mjs';
import * as taskReports from '../skills/autoskill/app/autoskill/task-reports.mjs';
import * as taskState from '../skills/autoskill/app/autoskill/task-state.mjs';

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-m3-state-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  return root;
}

function createEvidenceRun(root, projectId, caseObj, {
  status = 'Pass',
  businessStatus = 'Pass',
  performanceStatus = 'Unverified',
  assertions = [{ name: '状态码', passed: true }],
  performanceAssertions = [],
  reason = '',
} = {}) {
  const [frozen, manifest] = executionInputs.freeze(projectId, [caseObj.id], 'playwright', { root });
  const runId = db.newId('run');
  const attemptId = 'attempt-1';
  const startedAt = '2026-11-26T10:00:00.000+00:00';
  const finishedAt = '2026-11-26T10:00:01.000+00:00';
  const storedManifestRef = dataRefs.store(frozen.input_manifest, root);

  const attemptOutcome = {
    case_id: caseObj.id,
    status,
    business_status: businessStatus,
    execution_status: status,
    performance_status: performanceStatus,
    target_started: true,
    execution_only_pass: businessStatus === 'Unverified' && status === 'Pass',
    assertions,
    performance_assertions: performanceAssertions,
    request: { method: caseObj.method || 'GET' },
    response: { status: 200 },
  };
  const attemptReceipt = {
    id: attemptId,
    kind: 'case',
    run_id: runId,
    case_id: caseObj.id,
    input_hash: frozen.input_hash,
    case_content_hash: manifest.case_hashes[caseObj.id],
    case_scope_hash: manifest.scope_hashes[caseObj.id],
    started_at: startedAt,
    finished_at: finishedAt,
    target_started: true,
    state: 'completed',
    outcome: attemptOutcome,
  };
  const attemptFile = join(paths.localPath(root), 'runs', runId, 'attempts', `${attemptId}.json`);
  executionInputs.writeJson(attemptFile, attemptReceipt);
  const attemptRef = {
    id: attemptId,
    kind: 'case',
    path: dataRefs.store(attemptFile, root),
    sha256: executionInputs.contentHash(attemptReceipt),
    status,
    business_status: businessStatus,
  };
  const detail = {
    case_scope_hash: manifest.scope_hashes[caseObj.id],
    business_status: businessStatus,
    business_verified: businessStatus === 'Pass',
    execution_status: status,
    performance_status: performanceStatus,
    target_started: true,
    execution_only_pass: attemptOutcome.execution_only_pass,
    assertions,
    performance_assertions: performanceAssertions,
    request: attemptOutcome.request,
    response: attemptOutcome.response,
    attempts: [attemptRef],
  };

  db.execute(
    'INSERT INTO runs(id, project_id, engine, trigger, status, case_ids, total, done, passed, failed, blocked, reason, created_at, started_at, finished_at, input_manifest, input_hash) '
      + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      runId, projectId, 'playwright', 'manual', status === 'Pass' ? 'Pass' : 'Fail',
      JSON.stringify([caseObj.id]), 1, 1, status === 'Pass' ? 1 : 0, status === 'Fail' ? 1 : 0, 0,
      reason, startedAt, startedAt, finishedAt, storedManifestRef, frozen.input_hash,
    ],
    root,
  );
  db.execute(
    'INSERT INTO results(run_id, project_id, case_id, case_title, kind, engine, status, actual, reason, duration_ms, started_at, detail, prerequisite, case_content_hash, input_hash) '
      + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      runId, projectId, caseObj.id, caseObj.title, caseObj.kind || 'api', 'playwright', status,
      status === 'Pass' ? 'ok' : 'mismatch', reason, 20, startedAt,
      JSON.stringify(detail), 0, manifest.case_hashes[caseObj.id], frozen.input_hash,
    ],
    root,
  );
  const runRow = db.one('SELECT * FROM runs WHERE id = ?', [runId], root);
  const resultRow = db.one('SELECT * FROM results WHERE run_id = ?', [runId], root);
  return { runRow, resultRow, attemptFile };
}

test('caseOutcome classifies interrupted, execution-only, and malformed detail fields accurately', () => {
  for (const status of ['Blocked', 'Cancelled']) {
    assert.equal(taskState.caseOutcome({ status }, { target_started: false }, { evidenceValid: true }), 'not_run');
    assert.equal(taskState.caseOutcome({ status }, { target_started: true }, { evidenceValid: true }), 'fail');
    assert.equal(taskState.caseOutcome({ status, started_at: '2025-01-01' }, {}, { evidenceValid: true }), 'not_run');
  }
  assert.equal(
    taskState.caseOutcome({ status: 'Pass' }, { business_status: 'Unverified', execution_only_pass: true }, { evidenceValid: true }),
    'pass',
  );
  assert.equal(
    taskState.caseOutcome({ status: 'Pass' }, { business_status: 'Pass' }, { evidenceValid: false }),
    'fail',
  );
  assert.equal(
    taskState.caseOutcome({ status: 'Unverified' }, { business_status: 'Pass' }, { evidenceValid: true }),
    'fail',
  );
  assert.equal(
    taskState.caseOutcome({ status: 'Pass' }, { business_status: [], assertions: [null] }, { evidenceValid: true }),
    'fail',
  );
  assert.equal(
    taskState.caseOutcome(
      { status: 'Pass' },
      { business_status: 'Pass', performance_assertions: [null, { passed: false }] },
      { evidenceValid: true },
    ),
    'fail',
  );
});

test('taskState evaluates evidence, invalidates on tamper/loss, and preserves historical vs current scope', () => {
  const root = makeWorkspace();
  try {
    paths.withWorkspace(root, () => {
      const pid = projects.create('状态契约项目', 'http://127.0.0.1:9999', '', 'state-proj', root).id;
      const c = builder.api_case('TC-API-001', '健康检查', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
      projects.saveCases(pid, [c], { root });
      const savedCase = projects.getCase(pid, 'TC-API-001', root);
      const { runRow, resultRow, attemptFile } = createEvidenceRun(root, pid, savedCase);

      const resState = taskState.result(resultRow);
      assert.equal(resState.outcome, 'pass');
      assert.equal(resState.evidence, 'valid');
      assert.equal(resState.checks.business, 'pass');
      assert.equal(taskState.run(runRow).outcome, 'pass');

      const values = taskState.runValues(runRow);
      assert.equal(values.passed, 1);
      assert.equal(values.failed, 0);
      assert.equal(values.pass_rate, 1);

      // Tampering with stored detail invalidates evidence and refuses pass.
      const tamperedDetail = { ...JSON.parse(resultRow.detail), business_status: 'Fail' };
      const tampered = { ...resultRow, detail: JSON.stringify(tamperedDetail) };
      assert.equal(taskState.result(tampered).outcome, 'fail');

      // Deleting attempt receipt invalidates revision and run/result state until restored.
      const revBefore = taskState.revision(root);
      const originalAttempt = readFileSync(attemptFile);
      unlinkSync(attemptFile);
      assert.notEqual(taskState.revision(root), revBefore);
      assert.equal(taskState.result(resultRow).outcome, 'fail');
      writeFileSync(attemptFile, originalAttempt);
      assert.equal(taskState.run(runRow).outcome, 'pass');

      // Updating current case definition does not rewrite historical run verdict.
      assert.equal(taskState.currentResult(pid, savedCase, resultRow).current, true);
      savedCase.assertions.json_equals['/ok'] = false;
      projects.saveCases(pid, [savedCase], { root });
      const current = taskState.currentResult(pid, projects.getCase(pid, 'TC-API-001', root), resultRow);
      assert.equal(current.current, false);
      assert.equal(current.outcome, 'not_run');
      assert.equal(current.historical_outcome, 'pass');
      assert.equal(taskState.run(runRow).outcome, 'pass');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('taskReports enforces ready gate, handles missing bugs file on peek vs retry, and integrates with hostContext', async () => {
  const root = makeWorkspace();
  try {
    await paths.withWorkspace(root, async () => {
      const pid = projects.create('报告交付项目', 'http://127.0.0.1:9999', '', 'report-proj', root).id;
      const c = builder.api_case('TC-API-001', '健康检查', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
      projects.saveCases(pid, [c], { root });
      const savedCase = projects.getCase(pid, 'TC-API-001', root);
      const { runRow } = createEvidenceRun(root, pid, savedCase, {
        status: 'Fail',
        businessStatus: 'Fail',
        assertions: [{ name: '状态码', passed: false, expected: 200, actual: 500 }],
        reason: '状态码不符',
      });

      const receipt = taskReports.forRun(runRow.id, { root });
      assert.equal(receipt.status, 'ready');
      assert.equal(receipt.validation.workbook_readable, true);
      assert.equal(receipt.validation.markdown_readable, true);
      assert.equal(receipt.validation.bugs_readable, true);
      assert.ok(existsSync(receipt.excel));
      assert.ok(existsSync(receipt.markdown));
      assert.ok(existsSync(receipt.bugs));
      assert.equal(taskReports.download(receipt.report_id, 'bugs', { root }), receipt.bugs);

      // Binding host context reads projected run & report status cleanly.
      const bound = hostBindings.upsert({
        host: 'dsh',
        host_session_id: 'hs-1',
        task_session_id: 'ts-1',
        project_id: pid,
        run_id: runRow.id,
        idempotency_key: 'k-1',
      }, root);
      const ctx = await hostContext.read('dsh', 'hs-1', {
        bindingId: bound.binding.id,
        root,
        deps: { taskState, reportLocations, taskReports },
      });
      assert.equal(ctx.status, 'bound');
      assert.equal(ctx.reports[0].receipt_status, 'ready');
      assert.equal(ctx.reports[0].verification, 'verified');

      // Deleting bug report causes peek() & taskState.run() to report failed without silently regenerating.
      unlinkSync(receipt.bugs);
      assert.equal(taskReports.peek(receipt.report_id).status, 'failed');
      assert.equal(taskState.run(runRow).report, 'failed');

      // Explicit retry repairs from frozen snapshot without needing re-execution.
      const repaired = taskReports.retry(receipt.report_id, { root });
      assert.equal(repaired.status, 'ready');
      assert.ok(existsSync(repaired.bugs));

      // Location binding removal/restoration updates state revision without mutating DB.
      const locFile = reportLocations._index(receipt.report_id, root);
      const locBytes = readFileSync(locFile);
      unlinkSync(locFile);
      assert.equal(taskReports.peek(receipt.report_id).status, 'not_generated');
      const revNoLoc = taskState.revision(root);
      writeFileSync(locFile, locBytes);
      assert.notEqual(taskState.revision(root), revNoLoc);
      assert.equal(taskReports.peek(receipt.report_id).status, 'ready');

      // Recording snapshot creates recording_<hash> report.
      const recReceipt = taskReports.forRecording(pid, {
        started_at: '2026-11-26T12:00:00Z',
        session_id: 'rec-1',
        rand: 'abc',
      }, [savedCase], { root });
      assert.equal(recReceipt.status, 'ready');
      assert.ok(recReceipt.report_id.startsWith('recording_'));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('istqbSummary, taskMarkdown, and taskBugs redact passwords and never claim all_passed on failure or block', () => {
  const snapshot = {
    schema: 1,
    kind: 'run',
    task_id: 'run-istqb',
    project_id: 'order-sys',
    project: { id: 'order-sys', name: '订单系统', base_url: 'https://orders.example.test' },
    title: '退款回归',
    status: 'Fail',
    run_ids: ['run-istqb'],
    environment: ['环境：测试', '被测地址：https://orders.example.test'],
    metadata: {
      started_at: '2026-11-26T14:30:00Z',
      finished_at: '2026-11-26T14:31:00Z',
      account: { account_id: 'acc-a', label: '订单管理员 A', username: 'mock_admin_a', password: 'MOCK_SECRET_DO_NOT_LEAK' },
    },
    sources: {},
    notes: [],
    results: [],
    cases: [
      {
        definition: { id: 'TC-1', title: '通过用例' },
        result: { status: 'Pass', detail: { business_status: 'Pass' } },
        evidence_valid: true,
        run_id: 'run-istqb',
      },
      {
        definition: { id: 'TC-2', title: '失败用例' },
        result: { status: 'Fail', reason: '金额不符', detail: { business_status: 'Fail' } },
        evidence_valid: true,
        run_id: 'run-istqb',
      },
      {
        definition: { id: 'TC-3', title: '受阻用例' },
        result: { status: 'Blocked', reason: '前置失败', detail: { target_started: false } },
        evidence_valid: false,
        run_id: 'run-istqb',
      },
      {
        definition: { id: 'TC-4', title: '未执行用例' },
        result: null,
        evidence_valid: false,
        run_id: 'run-istqb',
      },
    ],
  };

  const summary = taskReportData.taskSummary(snapshot);
  assert.deepEqual(summary.istqb, {
    total: 4,
    executed: 3,
    passed: 1,
    failed: 1,
    blocked: 1,
    not_run: 1,
    all_passed: false,
    conclusion: '存在失败与受阻用例',
  });
  const [mdText] = taskMarkdown.render(snapshot, { excelLink: '功能测试用例.xlsx' });
  const [bugsText] = taskBugs.render(snapshot, { excelLink: '功能测试用例.xlsx' });
  for (const text of [mdText, bugsText]) {
    assert.ok(text.includes('总用例 4 ｜ 本次执行 3 ｜ 通过 1 ｜ 失败 1 ｜ 受阻 1 ｜ 未执行 1'));
    assert.ok(text.includes('订单管理员 A'));
    assert.ok(!text.includes('MOCK_SECRET_DO_NOT_LEAK'));
    assert.ok(!text.includes('全部通过'));
  }

  const blockedOnly = { ...snapshot, status: 'Blocked', cases: [snapshot.cases[0], snapshot.cases[2]] };
  const [mdBlocked, blockedSummary] = taskMarkdown.render(blockedOnly, { excelLink: '功能测试用例.xlsx' });
  assert.equal(blockedSummary.istqb.blocked, 1);
  assert.equal(blockedSummary.istqb.all_passed, false);
  assert.ok(!mdBlocked.includes('全部通过'));
});

test('logicalCases and taskBugs separate script locator errors and resolved retries from open product bugs', () => {
  const defPassAfterFail = { id: 'TC-RETRY-001', title: '修正定位器后复测通过' };
  const defLocatorErr = { id: 'TC-LOC-001', title: '臆造定位器 cart-clear 失败' };
  const defRealBug = { id: 'TC-BUG-001', title: '下单后库存未扣减' };
  const snapshot = {
    schema: 1,
    kind: 'design',
    task_id: 'task-stratified-1',
    project_id: 'shop-1',
    project: { id: 'shop-1', name: '星选商城', base_url: 'http://127.0.0.1:8792' },
    status: 'Fail',
    metadata: {},
    cases: [
      {
        definition: defPassAfterFail,
        run_id: 'run-fail-1',
        evidence_valid: true,
        result: { status: 'Fail', category: 'locator_not_found', reason: '页面上找不到 old-btn', detail: { business_status: 'Fail' } },
      },
      {
        definition: defPassAfterFail,
        run_id: 'run-pass-2',
        evidence_valid: true,
        result: { status: 'Pass', detail: { business_status: 'Pass' } },
      },
      {
        definition: defLocatorErr,
        run_id: 'run-loc-1',
        evidence_valid: true,
        result: { status: 'Fail', category: 'locator_not_found', reason: '页面上找不到 testid=cart-clear', detail: { business_status: 'Fail' } },
      },
      {
        definition: defRealBug,
        run_id: 'run-bug-1',
        evidence_valid: true,
        result: { status: 'Fail', category: 'assertion_failed', reason: '库存仍为 6，预期为 5', detail: { business_status: 'Fail' } },
      },
    ],
  };

  const groups = taskReportData.logicalCases(snapshot);
  const retried = groups.find((g) => g.definition.id === 'TC-RETRY-001');
  assert.equal(retried.status, 'Pass');
  assert.equal(retried.final_status, 'Pass');
  assert.equal(retried.has_historical_failure, true);

  const summary = taskReportData.istqbSummary(snapshot, groups);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 2);

  const [bugsText, bugsSummary] = taskBugs.render(snapshot, { excelLink: '功能测试用例.xlsx' });
  assert.equal(bugsSummary.issues, 1);
  assert.equal(bugsSummary.non_bug_issues, 1);
  assert.equal(bugsSummary.resolved_issues, 1);
  assert.equal(bugsSummary.counts.business, 1);
  assert.equal(bugsSummary.counts.script_locator, 1);
  assert.ok(bugsText.includes('## 产品缺陷候选（1 条）'));
  assert.ok(bugsText.includes('## 非产品缺陷（脚本/定位器/环境阻塞，1 条）'));
  assert.ok(bugsText.includes('## 已复测通过（历史失败记录，1 条）'));
});
