import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as casePlans from '../skills/autoskill/app/autoskill/case-plans.mjs';
import * as dataRefs from '../skills/autoskill/app/autoskill/data-refs.mjs';
import * as db from '../skills/autoskill/app/autoskill/database.mjs';
import * as deliverables from '../skills/autoskill/app/autoskill/deliverables.mjs';
import * as deliveryLayout from '../skills/autoskill/app/autoskill/delivery-layout.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as planExecution from '../skills/autoskill/app/autoskill/plan-execution.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';
import * as taskWorkbook from '../skills/autoskill/app/autoskill/task-workbook.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';

function makeWorkspace() {
  const folder = mkdtempSync(join(tmpdir(), 'autoskill-m3-plans-'));
  const root = join(folder, 'data');
  const devRepo = join(folder, 'dev-repo');
  mkdirSync(paths.localPath(root), { recursive: true });
  mkdirSync(devRepo, { recursive: true });
  return { folder, root, devRepo };
}

function writeJsonFile(file, value) {
  writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

function insertPassingEvidenceRun(root, pid, caseObj, startedAt = db.now(), finishedAt = db.now()) {
  const [frozen, manifest] = executionInputs.freeze(pid, [caseObj.id], 'playwright', { root });
  const runId = db.newId('run');
  const attemptId = 'attempt-1';
  const attemptFile = join(paths.localPath(root), 'runs', runId, 'attempts', `${attemptId}.json`);
  const outcome = {
    case_id: caseObj.id,
    status: 'Pass',
    business_status: 'Pass',
    execution_status: 'Pass',
    performance_status: 'Unverified',
    target_started: true,
    execution_only_pass: false,
    assertions: [{ name: '状态码', passed: true }],
    performance_assertions: [],
    request: { method: 'GET' },
    response: { status: 200 },
  };
  const receipt = {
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
    outcome,
  };
  executionInputs.writeJson(attemptFile, receipt);
  const detail = {
    case_scope_hash: manifest.scope_hashes[caseObj.id],
    business_status: 'Pass',
    business_verified: true,
    execution_status: 'Pass',
    performance_status: 'Unverified',
    target_started: true,
    execution_only_pass: false,
    assertions: outcome.assertions,
    performance_assertions: [],
    request: outcome.request,
    response: outcome.response,
    attempts: [{
      id: attemptId,
      kind: 'case',
      path: dataRefs.store(attemptFile, root),
      sha256: executionInputs.contentHash(receipt),
      status: 'Pass',
      business_status: 'Pass',
    }],
  };
  db.execute(
    'INSERT INTO runs(id, project_id, engine, trigger, status, case_ids, total, done, passed, failed, blocked, reason, created_at, started_at, finished_at, input_manifest, input_hash) '
      + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      runId, pid, 'playwright', 'manual', 'Pass', JSON.stringify([caseObj.id]),
      1, 1, 1, 0, 0, '', startedAt, startedAt, finishedAt,
      dataRefs.store(frozen.input_manifest, root), frozen.input_hash,
    ],
    root,
  );
  db.execute(
    'INSERT INTO results(run_id, project_id, case_id, case_title, kind, engine, status, actual, reason, duration_ms, started_at, detail, prerequisite, case_content_hash, input_hash) '
      + 'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      runId, pid, caseObj.id, caseObj.title, caseObj.kind || 'api', 'playwright', 'Pass', 'ok', '', 15, startedAt,
      JSON.stringify(detail), 0, manifest.case_hashes[caseObj.id], frozen.input_hash,
    ],
    root,
  );
  return db.one('SELECT * FROM runs WHERE id = ?', [runId], root);
}

test('plan.write, duplicate detection, rule updates, mark, link, sync, and retest work end-to-end', () => {
  const { folder, root } = makeWorkspace();
  try {
    paths.withWorkspace(root, () => {
      taskContext.withSession('plan-session-1', () => {
        const pid = projects.create('=1+1', 'http://127.0.0.1:9999', '', 'plan-proj', root).id;
        const apiCase = builder.api_case('TC-API-001', '健康检查', 'GET', '/health', { status: 200, json_equals: { '/ok': true } });
        projects.saveCases(pid, [apiCase], { root });

        const reqDoc = join(folder, 'req.md');
        writeFileSync(reqDoc, '# 需求文档 v1', 'utf8');
        const designFile = writeJsonFile(join(folder, 'v1.json'), [
          {
            id: 'TC-001',
            title: '核心下单',
            priority: '高',
            business_path: ['商城', '下单'],
            steps: ['提交订单'],
            expected: ['1. 显示下单成功。'],
            source: '需求v1',
          },
          {
            id: 'TC-002',
            title: '查看帮助',
            priority: '低',
            business_path: ['商城', '帮助'],
            steps: ['打开帮助'],
            expected: ['1. 显示帮助页。'],
            source: '需求v1',
          },
        ]);

        const first = plan.write(pid, designFile, { sourceDoc: reqDoc, requirement: '商城下单', root });
        assert.equal(first.cases, 2);
        assert.equal(first.test_report.status, 'ready');
        assert.ok(existsSync(first.initial_excel));
        assert.ok(existsSync(first.delivery_excel));
        assert.equal(plan.show({ root }).cases.map((r) => r.priority).join(','), 'P0,P2');

        // Duplicate write with same sourceDoc + identical cases reuses existing delivery.
        const dup = plan.write(pid, designFile, { sourceDoc: reqDoc, requirement: '商城下单', root });
        assert.equal(dup.duplicate, true);
        assert.equal(dup.task_id, first.task_id);

        // Rule update marks modified & added rows for re-verification.
        const v2File = writeJsonFile(join(folder, 'v2.json'), [
          {
            id: 'TC-001',
            title: '核心下单',
            priority: '高',
            business_path: ['商城', '下单'],
            steps: ['提交订单'],
            expected: ['1. 显示“订单已受理”。'],
            source: '需求v2',
          },
          {
            id: 'TC-002',
            title: '查看帮助',
            priority: '低',
            business_path: ['商城', '帮助'],
            steps: ['打开帮助'],
            expected: ['1. 显示帮助页。'],
            source: '需求v1',
          },
          {
            id: 'TC-003',
            title: '余额不足提示',
            priority: '中',
            business_path: ['商城', '下单'],
            steps: ['提交超额订单'],
            expected: ['1. 提示余额不足。'],
            source: '需求v2',
          },
        ]);
        const updated = plan.write(pid, v2File, { requirement: '商城下单', root });
        assert.deepEqual(updated.changes.modified, ['TC-001']);
        assert.deepEqual(updated.changes.added, ['TC-003']);
        assert.deepEqual(updated.changes.unchanged, ['TC-002']);

        // Literal =3+3 note and Blocked -> 未执行 normalization.
        const marked = plan.mark('TC-001', '阻塞', '=3+3', { root });
        assert.equal(marked.status, '未执行');
        const wb = loadWorkbook(marked.excel);
        try {
          assert.equal(wb.getSheet('用例').getCell('J2').value, '=3+3');
          assert.equal(wb.getSheet('用例').getCell('J2').data_type, 's');
        } finally {
          wb.close();
        }

        // Link TC-002, bind passing run to TC-001, and verify retest plan.
        const linked = plan.link('TC-002', pid, 'TC-API-001', 1, { root });
        assert.equal(linked.replay, `${pid}/TC-API-001`);
        const savedCase = projects.getCase(pid, 'TC-API-001', root);
        const passRun = insertPassingEvidenceRun(root, pid, savedCase);
        const bound = plan.bindExecution('TC-001', pid, savedCase, passRun.id, { root });
        assert.equal(bound.case, 'TC-001');

        const retestPlan = planExecution.retest(pid, { taskId: updated.task_id, root });
        assert.deepEqual(retestPlan.replay_case_ids, ['TC-API-001']);
        assert.deepEqual(retestPlan.needs_recording.map((i) => i.plan_case), ['TC-002', 'TC-003']);
        assert.throws(
          () => planExecution.retest(pid, { taskId: updated.task_id, caseIds: ['TC-001'], root }),
          /未通过/,
        );
      });
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('casePlans isolates sessions, checks revisions, imports, applies designs, exports, and runs with injected deps', async () => {
  const { folder, root } = makeWorkspace();
  try {
    await paths.withWorkspace(root, async () => {
      const pid = projects.create('设计表项目', 'http://127.0.0.1:9999', '', 'design-proj', root).id;
      const doc = {
        description: '验证服务返回真实健康状态',
        preconditions: '服务已经运行，健康检查数据已固定',
        steps: ['1. 查询服务健康状态', '2. 检查健康检查结果'],
        expected: '2. 服务状态为健康，ok 标记为 true。',
        source: '本地合成健康服务需求',
        module: '运维/健康',
        business_path: ['设计表项目', '运维', '健康'],
        priority: 'P0',
        prefix: 'JK',
      };
      const apiCase = builder.api_case('API-001', '健康检查', 'GET', '/health', { status: 200, json_equals: { '/ok': true } }, {
        test_case_document: doc,
      });
      projects.saveCases(pid, [apiCase], { root });

      const initView = casePlans.get(pid, '', { root });
      assert.equal(initView.exists, false);

      const saved = casePlans.save(pid, {
        id: 'PLAN-001',
        title: '健康检查',
        module: '运维/健康',
        type: '接口',
        priority: 'P1',
        preconditions: '服务已运行',
        steps: '1. 请求健康接口',
        expected: '1. ok 为 true',
        author: '测试人员',
        description: '验证服务健康',
        source: '合成需求',
        requirement_ids: ['legacy/REQ-RECORDED'],
      }, { expectedRevision: initView.revision, root });
      assert.equal(saved.exists, true);
      assert.equal(saved.rows[0].status, 'NotRun');

      // Different session stays isolated.
      assert.equal(casePlans.get(pid, 'other-session', { root }).exists, false);

      // Stale revision throws.
      assert.throws(
        () => casePlans.save(pid, { title: 'stale' }, { caseId: 'PLAN-001', expectedRevision: initView.revision, root }),
        /设计表已变化/,
      );

      // Read-only execution fields rejected.
      assert.throws(
        () => casePlans.save(pid, { status: 'Pass' }, { caseId: 'PLAN-001', expectedRevision: saved.revision, root }),
        /只读/,
      );

      // Link to API-001, insert passing run, sync, and run via injected runner/jobs.
      const linked = casePlans.link(pid, 'PLAN-001', 'API-001', { expectedRevision: saved.revision, root });
      insertPassingEvidenceRun(root, pid, projects.getCase(pid, 'API-001', root));
      const synced = casePlans.sync(pid, { expectedRevision: linked.revision, root });
      assert.equal(synced.rows[0].status, 'Pass');
      assert.ok(synced.rows[0].evidence.reason.includes('覆盖关系待确认'));

      // Run with lazy-mocked runner + jobs.
      const dispatched = await casePlans.run(pid, ['PLAN-001'], {
        root,
        deps: {
          runner: {
            create: (p, ids, eng) => ({ id: 'run-mock', project_id: p, case_ids: ids, engine: eng }),
          },
          jobs: {
            ensureWorker: () => ({ status: 'started' }),
          },
        },
      });
      assert.equal(dispatched.id, 'run-mock');
      assert.deepEqual(dispatched.case_ids, ['API-001']);

      // History preserves previous version; export generates 14-column workbook.
      assert.ok(synced.history.some((h) => h.version === saved.version));
      const old = casePlans.history(pid, saved.version, { root });
      assert.equal(old.rows.length, 1);
      const exportedPath = casePlans.export(pid, { root });
      const exportedBook = loadWorkbook(exportedPath);
      try {
        assert.deepEqual(
          exportedBook.getSheet('功能测试用例').row(1).slice(0, 14).map((c) => c.value),
          taskWorkbook.HEADERS,
        );
      } finally {
        exportedBook.close();
      }

      // Import existing case and apply functional design cleanly.
      const imported = casePlans.importCases(pid, ['API-001'], { expectedRevision: synced.revision, root });
      assert.equal(imported.rows.length, 2);
      const applied = casePlans.applyToCase(pid, 'API-001', { expectedRevision: imported.revision, root });
      assert.equal(applied.case_id, 'API-001');
      assert.ok(applied.case_revision > 1);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('deliveryLayout handles single-requirement layout, multi-requirement migration, paired minute reports, and manual-edit diff', async () => {
  const { folder, root, devRepo } = makeWorkspace();
  try {
    await paths.withWorkspace(root, async () => {
      const deliveryRoot = deliveryLayout.deliveryRoot(devRepo, root);
      const manifest = deliveryLayout.loadManifest(deliveryRoot, root);
      const [key1, name1] = deliveryLayout.resolveRequirement(manifest, {
        requirement: '退款需求',
        project: { id: 'order-sys', name: '订单系统' },
      });
      const p1 = deliveryLayout.prepareRequirementFolder(deliveryRoot, manifest, key1, name1, {
        projectId: 'order-sys',
        taskId: 'plan-1',
      });
      assert.equal(manifest.mode, 'single');
      assert.equal(p1.folder, deliveryRoot);

      // Write workbook + paired minute reports at root.
      const wb1 = join(folder, 'wb1.xlsx');
      const pid = projects.create('订单系统', 'http://127.0.0.1:9999', '', 'order-sys', root).id;
      const d1 = writeJsonFile(join(folder, 'd1.json'), [{
        id: 'TC-001',
        title: '未发货订单允许退款',
        business_path: ['订单系统', '退款'],
        steps: ['进入订单详情', '点击【申请退款】'],
        expected: ['2. 提示退款申请成功。'],
        source: '退款需求',
      }]);
      const written1 = plan.write(pid, d1, { requirement: '退款需求', root });
      deliveryLayout.atomicCopy(written1.delivery_excel, join(p1.folder, deliveryLayout.WORKBOOK_NAME));
      const fixedNow = new Date(2026, 10, 26, 14, 30, 0);
      const [md1, bug1] = deliveryLayout.allocateReportNames(p1.folder, { now: fixedNow });
      assert.equal(md1, '测试报告-20261126-1430.md');
      assert.equal(bug1, 'Bug清单-20261126-1430.md');
      writeFileSync(join(p1.folder, md1), '# report 1\n', 'utf8');
      writeFileSync(join(p1.folder, bug1), '# bugs 1\n', 'utf8');

      // Same minute allocates -2 suffix.
      const [md2, bug2] = deliveryLayout.allocateReportNames(p1.folder, { now: fixedNow });
      assert.equal(md2, '测试报告-20261126-1430-2.md');
      assert.equal(bug2, 'Bug清单-20261126-1430-2.md');

      // Second independent requirement migrates existing files into subfolder.
      const p2 = deliveryLayout.prepareRequirementFolder(deliveryRoot, manifest, '优惠券需求', '优惠券需求', {
        projectId: 'order-sys',
        taskId: 'plan-2',
      });
      assert.equal(manifest.mode, 'multi');
      assert.equal(p2.migrated.requirement, '退款需求');
      assert.deepEqual(
        new Set(readdirSync(deliveryRoot)),
        new Set(['退款需求', '优惠券需求']),
      );
      assert.ok(existsSync(join(deliveryRoot, '退款需求', deliveryLayout.WORKBOOK_NAME)));
      assert.ok(existsSync(join(deliveryRoot, '退款需求', md1)));
      assert.ok(existsSync(join(deliveryRoot, '退款需求', bug1)));
      deliveryLayout.saveManifest(deliveryRoot, manifest, root);
      assert.ok(existsSync(deliveryLayout.manifestPath(deliveryRoot, root)));

      // Manual edit comparison produces conversational diff & merge preview.
      const existingWbPath = join(deliveryRoot, '退款需求', deliveryLayout.WORKBOOK_NAME);
      const wbEdit = loadWorkbook(existingWbPath);
      const sheet = wbEdit.getSheet('功能测试用例');
      for (let r = 2; r <= sheet.max_row; r += 1) {
        if (String(sheet.cell(r, 1).value || '').startsWith('FT-')) {
          sheet.cell(r, 13, '人工补充：财务需核对退款凭证号');
          break;
        }
      }
      wbEdit.save(existingWbPath);
      wbEdit.close();

      const d2 = writeJsonFile(join(folder, 'd2.json'), [
        {
          id: 'TC-001',
          title: '未发货订单允许退款',
          business_path: ['订单系统', '退款'],
          steps: ['进入订单详情', '点击【申请退款】'],
          expected: ['2. 提示退款申请成功。'],
          source: '退款需求',
        },
        {
          id: 'TC-002',
          title: '已发货订单拒绝退款',
          business_path: ['订单系统', '退款'],
          steps: ['点击【申请退款】'],
          expected: ['1. 提示不可退款。'],
          source: '退款需求',
        },
      ]);
      const written2 = plan.write(pid, d2, { requirement: '退款需求', root });
      const diff = deliveryLayout.compareWorkbooks(existingWbPath, written2.delivery_excel);
      assert.equal(diff.modified, true);
      assert.ok(diff.diff_summary.includes('手工修改'));
      assert.ok(diff.diff_summary.includes('财务需核对退款凭证号'));
      assert.ok(diff.diff_summary.includes('--overwrite-delivery'));
      assert.ok(diff.merge_preview.includes('保留人工修改'));
      assert.ok(diff.merge_preview.includes('本次新增'));

      // Deliverables integration with deliveryLayout works smoothly.
      const receipt = await deliverables.planReceipt(pid, {
        sourcePath: written2.delivery_excel,
        requirement: '优惠券需求',
        force: true,
        root,
        deliveryDir: devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(receipt.status, 'delivered');
      assert.equal(existsSync(wb1), false);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('deliverables.planReceipt and reportReceipt enforce compare direction, manifest persistence, and error propagation', async () => {
  const { folder, root, devRepo } = makeWorkspace();
  try {
    await paths.withWorkspace(root, async () => {
      const pid = projects.create('订单系统', 'http://127.0.0.1:9999', '', 'order-sys', root).id;
      const dInitial = writeJsonFile(join(folder, 'init.json'), [
        {
          id: 'TC-001',
          title: '下单校验库存',
          business_path: ['订单系统', '下单'],
          steps: ['提交订单'],
          expected: ['1. 库存扣减成功。'],
          source: '需求A',
        },
        {
          id: 'TC-999',
          title: '用户手工补充用例',
          business_path: ['订单系统', '下单'],
          steps: ['手工检查发票抬头'],
          expected: ['1. 抬头正确显示。'],
          source: '需求A',
        },
      ]);
      const initPlan = plan.write(pid, dInitial, { requirement: '需求A', root });

      const dIncoming = writeJsonFile(join(folder, 'incoming.json'), [
        {
          id: 'TC-001',
          title: '下单校验库存',
          business_path: ['订单系统', '下单'],
          steps: ['提交订单并校验锁定'],
          expected: ['1. 库存扣减成功。'],
          source: '需求A',
        },
        {
          id: 'TC-002',
          title: '新版新增优惠券校验',
          business_path: ['订单系统', '下单'],
          steps: ['选择过期优惠券提交'],
          expected: ['1. 提示优惠券已过期。'],
          source: '需求A',
        },
      ]);
      const incomingPlan = plan.write(pid, dIncoming, { requirement: '需求A', root });
      const incomingCopy = join(folder, 'incoming-upload.xlsx');
      deliveryLayout.atomicCopy(incomingPlan.delivery_excel, incomingCopy);

      // First delivery establishes user's 功能测试用例.xlsx.
      const firstReceipt = await deliverables.planReceipt(pid, {
        sourcePath: initPlan.delivery_excel,
        requirement: '需求A',
        force: false,
        root,
        deliveryDir: devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(firstReceipt.status, 'delivered');

      // Non-forced second delivery compares target (existing user file) vs sourcePath (incoming).
      const conflictReceipt = await deliverables.planReceipt(pid, {
        sourcePath: incomingCopy,
        requirement: '需求A',
        force: false,
        root,
        deliveryDir: devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(conflictReceipt.status, 'conflict');
      assert.equal(conflictReceipt.reason, 'manual_edits_detected');
      assert.equal(conflictReceipt.written, false);
      assert.ok(
        conflictReceipt.diff.diff_details.user_only.some((item) => item.original_id === 'TC-999' || item.id === 'TC-999'),
        'user_only should include TC-999 from existing user workbook',
      );
      assert.ok(
        conflictReceipt.diff.diff_details.incoming_only.some((item) => item.original_id === 'TC-002' || item.id === 'TC-002'),
        'incoming_only should include TC-002 from incoming workbook',
      );
      assert.ok(conflictReceipt.diff.diff_summary.includes(deliveryLayout.WORKBOOK_NAME));
      assert.equal(conflictReceipt.diff.diff_summary.includes('incoming-upload.xlsx'), false);

      // reportReceipt + allocateReportNames persists manifest & task_ids, and detects conflicts when force=false.
      const md1 = join(folder, 'brief-1.md');
      const bug1 = join(folder, 'bugs-1.md');
      writeFileSync(md1, '# brief 1\n', 'utf8');
      writeFileSync(bug1, '# bugs 1\n', 'utf8');
      const rep1 = await deliverables.reportReceipt(pid, 'run-1', {
        workbookPath: incomingCopy,
        briefPath: md1,
        bugsPath: bug1,
        requirement: '需求A',
        force: false,
        root,
        deliveryDir: devRepo,
        deps: { deliveryLayout },
      });
      const dRoot = deliveryLayout.deliveryRoot(devRepo, root);
      const savedManifest = deliveryLayout.loadManifest(dRoot, root);
      assert.ok(Object.values(savedManifest.requirements).some((entry) => entry.name === '需求A' && entry.task_ids.includes('run-1')));
      assert.equal(rep1.artifacts.workbook.status, 'conflict');
      assert.equal(rep1.artifacts.brief.status, 'delivered');
      assert.equal(rep1.artifacts.bugs.status, 'delivered');

      // Second requirement via allocateReportNames migrates single->multi and persists manifest.
      const alloc2 = deliveryLayout.allocateReportNames(pid, 'run-2', {
        requirement: '需求B',
        root,
        deliveryDir: devRepo,
      });
      assert.equal(alloc2.error, undefined);
      assert.equal(alloc2.migrated.requirement, '需求A');
      const migratedManifest = deliveryLayout.loadManifest(dRoot, root);
      assert.equal(migratedManifest.mode, 'multi');
      assert.ok(Object.values(migratedManifest.requirements).some((entry) => entry.name === '需求B' && entry.task_ids.includes('run-2')));

      // allocateReportNames propagates prepareFullRequirementFolder error cleanly without falling back to dRoot.
      const folderErr = makeWorkspace();
      try {
        await paths.withWorkspace(folderErr.root, () => {
          const errPid = projects.create('故障项目', 'http://127.0.0.1:9999', '', 'err-proj', folderErr.root).id;
          const errDRoot = deliveryLayout.deliveryRoot(folderErr.devRepo, folderErr.root);
          const firstAlloc = deliveryLayout.allocateReportNames(errPid, 'run-a', {
            requirement: '需求甲',
            root: folderErr.root,
            deliveryDir: folderErr.devRepo,
          });
          writeFileSync(firstAlloc.workbook, 'stub', 'utf8');
          // Placing a directory at the migration target file path forces renameSync to fail cleanly with rollback.
          mkdirSync(join(errDRoot, '需求甲', deliveryLayout.WORKBOOK_NAME), { recursive: true });
          const failedAlloc = deliveryLayout.allocateReportNames(errPid, 'run-b', {
            requirement: '需求乙',
            root: folderErr.root,
            deliveryDir: folderErr.devRepo,
          });
          assert.ok(failedAlloc.error);
          assert.equal(failedAlloc.workbook, undefined);
          assert.equal(deliveryLayout.loadManifest(errDRoot, folderErr.root).mode, 'single');
        });
      } finally {
        rmSync(folderErr.folder, { recursive: true, force: true });
      }

      // planReceipt propagates prepareRequirementFolder error cleanly without throwing TypeError.
      const errResult = await deliverables.planReceipt(pid, {
        sourcePath: incomingCopy,
        requirement: '需求A',
        root,
        deliveryDir: devRepo,
        deps: {
          deliveryLayout: {
            ...deliveryLayout,
            prepareRequirementFolder: () => ({
              error: { name: '功能测试用例.xlsx', code: 'file_in_use', reason: '文件正被占用' },
              requirement: '需求A',
            }),
          },
        },
      });
      assert.equal(errResult.written, false);
      assert.ok(errResult.error || errResult.status === 'conflict' || errResult.status === 'error');
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('plan.mark persists into frozen report, survives plan.sync, and is superseded by new execution binding', () => {
  const folder = mkdtempSync(join(tmpdir(), 'autoskill-plan-mark-sync-'));
  const root = join(folder, 'data');
  try {
    db.init(root);
    taskContext.withSession('plan-mark-sync-sess', () => {
      const created = projects.createProject('mark-shop', 'http://127.0.0.1:8792', '', null, root);
      const pid = created.id;
      const planFile = join(folder, 'cases.json');
      writeFileSync(planFile, JSON.stringify([
        { id: 'TC-M-001', module: '订单', title: '库存回滚', steps: '取消订单', expected: '库存加一' },
        { id: 'TC-M-002', module: '订单', title: '正常下单', steps: '提交订单', expected: '生成待支付订单' },
      ]), 'utf8');
      plan.write(pid, planFile, { requirement: '订单同步', root });

      assert.throws(() => plan.mark('TC-M-002', '通过', '无入库直接标通过', { root }), /拒绝将 TC-M-002 标记为通过/);
      const markedPass = plan.mark('TC-M-002', '通过', '人工核验通过', { manual: true, root });
      assert.equal(markedPass.status, '通过');
      assert.ok(markedPass.test_report?.report_id);

      const markedBlocked = plan.mark('TC-M-001', '阻塞', '被下单不扣库存遮蔽', { root });
      assert.equal(markedBlocked.status, '未执行');

      // plan.sync must NOT overwrite manual marks back to old state.
      plan.sync(false, { root });
      const afterSync = plan.show({ root });
      const row1 = afterSync.cases.find((c) => c.id === 'TC-M-001');
      const row2 = afterSync.cases.find((c) => c.id === 'TC-M-002');
      assert.equal(row2.status, '通过');
      assert.equal(row1.status, '未执行');

      // Frozen report snapshot must reflect plan.mark statuses.
      const execState = planExecution._read({ root });
      assert.equal(execState.manual_marks['TC-M-002'].status, 'Pass');
      assert.equal(execState.manual_marks['TC-M-001'].raw_status, '阻塞');
      const ev2 = planExecution.evidence(pid, row2, { root });
      assert.equal(ev2.status, 'Pass');
      assert.equal(ev2.manual_mark, true);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('plan executionGate blocks premature completion when unexecuted or when passed rows are not published to case library', () => {
  const folder = mkdtempSync(join(tmpdir(), 'autoskill-exec-gate-'));
  const root = join(folder, 'data');
  try {
    db.init(root);
    taskContext.withSession('exec-gate-sess', () => {
      const created = projects.createProject('gate-shop', 'http://127.0.0.1:8792', '', null, root);
      const pid = created.id;
      const planFile = join(folder, 'cases.json');
      writeFileSync(planFile, JSON.stringify([
        { id: 'TC-G-001', module: '购物车', title: '加购商品', steps: '点击加购', expected: '角标加一' },
      ]), 'utf8');

      // 1. Right after plan.write -> NOT_STARTED, cannot claim done.
      const written = plan.write(pid, planFile, { requirement: '门禁测试', root });
      assert.equal(written.execution_gate, 'NOT_STARTED');
      assert.equal(written.can_claim_done, false);
      assert.equal(written.task_complete, false);

      // 2. Marking Pass without any published case in library requires manual:true and yields UNPUBLISHED_PASSES.
      assert.throws(() => plan.mark('TC-G-001', '通过', '未入库', { root }), /拒绝将 TC-G-001 标记为通过/);
      plan.mark('TC-G-001', '通过', '人工标记通过但未入库', { manual: true, root });
      const shownUnpub = plan.show({ root });
      assert.equal(shownUnpub.execution_gate, 'UNPUBLISHED_PASSES');
      assert.equal(shownUnpub.can_claim_done, false);
      assert.deepEqual(shownUnpub.unpublished_passed_cases, ['TC-G-001']);

      // 3. Once a real case is saved and linked -> COMPLETE, can claim done.
      const savedCase = builder.api_case('TC-API-001', '加购商品', 'GET', '/health', { status: 200 });
      projects.saveCases(pid, [savedCase], { root });
      plan.link('TC-G-001', pid, 'TC-API-001', 1, { root });
      const shownDone = plan.show({ root });
      assert.equal(shownDone.execution_gate, 'COMPLETE');
      assert.equal(shownDone.can_claim_done, true);
      assert.equal(shownDone.published_cases_count, 1);
      assert.deepEqual(shownDone.unpublished_passed_cases, []);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('adding a second requirement never overwrites an existing workbook in target subdirectories, even with --overwrite-delivery', async () => {
  // Scenario 1: single -> multi migration refuses to replace an existing workbook in requirement 1's target subfolder.
  const ws1 = makeWorkspace();
  try {
    await paths.withWorkspace(ws1.root, async () => {
      const pid = projects.create('订单系统', 'http://127.0.0.1:9999', '', 'order-mig', ws1.root).id;
      const d1 = writeJsonFile(join(ws1.folder, 'd1.json'), [{
        id: 'TC-001',
        title: '主流程下单',
        business_path: ['订单系统', '下单'],
        steps: ['提交订单'],
        expected: ['1. 下单成功。'],
        source: '需求甲',
      }]);
      const d2 = writeJsonFile(join(ws1.folder, 'd2.json'), [{
        id: 'TC-002',
        title: '优惠券核销',
        business_path: ['订单系统', '优惠券'],
        steps: ['使用优惠券'],
        expected: ['1. 优惠金额生效。'],
        source: '需求乙',
      }]);
      const w1 = plan.write(pid, d1, { requirement: '需求甲', root: ws1.root });
      const w2 = plan.write(pid, d2, { requirement: '需求乙', root: ws1.root });

      const r1 = await deliverables.planReceipt(pid, {
        sourcePath: w1.delivery_excel,
        requirement: '需求甲',
        force: false,
        root: ws1.root,
        deliveryDir: ws1.devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(r1.status, 'delivered');

      const dRoot = deliveryLayout.deliveryRoot(ws1.devRepo, ws1.root);
      const rootWb = join(dRoot, deliveryLayout.WORKBOOK_NAME);
      const rootWbBefore = readFileSync(rootWb);

      // Pre-existing workbook inside requirement 1's target subfolder.
      const existingSubWb = join(dRoot, '需求甲', deliveryLayout.WORKBOOK_NAME);
      mkdirSync(join(dRoot, '需求甲'), { recursive: true });
      const sentinelBytes = Buffer.from('SENTINEL-EXISTING-WORKBOOK-CONTENT-A', 'utf8');
      writeFileSync(existingSubWb, sentinelBytes);

      // Adding second requirement WITHOUT overwrite must NOT replace existingSubWb.
      const r2NoForce = await deliverables.planReceipt(pid, {
        sourcePath: w2.delivery_excel,
        requirement: '需求乙',
        force: false,
        root: ws1.root,
        deliveryDir: ws1.devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(r2NoForce.status, 'conflict');
      assert.equal(r2NoForce.written, false);
      assert.deepEqual(readFileSync(existingSubWb), sentinelBytes, 'existing workbook in subfolder must remain intact without force');
      assert.deepEqual(readFileSync(rootWb), rootWbBefore, 'root workbook must remain intact on migration conflict');
      assert.equal(deliveryLayout.loadManifest(dRoot, ws1.root).mode, 'single');

      // Adding second requirement WITH --overwrite-delivery (force: true) must STILL NOT replace existingSubWb.
      const r2Force = await deliverables.planReceipt(pid, {
        sourcePath: w2.delivery_excel,
        requirement: '需求乙',
        force: true,
        root: ws1.root,
        deliveryDir: ws1.devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(r2Force.status, 'conflict');
      assert.equal(r2Force.written, false);
      assert.deepEqual(readFileSync(existingSubWb), sentinelBytes, 'existing workbook in subfolder must remain intact even with force=true');
      assert.deepEqual(readFileSync(rootWb), rootWbBefore);
      assert.equal(deliveryLayout.loadManifest(dRoot, ws1.root).mode, 'single');
    });
  } finally {
    rmSync(ws1.folder, { recursive: true, force: true });
  }

  // Scenario 2: adding a second requirement when an untracked subfolder with the same name already contains a workbook.
  const ws2 = makeWorkspace();
  try {
    await paths.withWorkspace(ws2.root, async () => {
      const pid = projects.create('订单系统', 'http://127.0.0.1:9999', '', 'order-new', ws2.root).id;
      const d1 = writeJsonFile(join(ws2.folder, 'd1.json'), [{
        id: 'TC-001',
        title: '主流程下单',
        business_path: ['订单系统', '下单'],
        steps: ['提交订单'],
        expected: ['1. 下单成功。'],
        source: '需求甲',
      }]);
      const d2 = writeJsonFile(join(ws2.folder, 'd2.json'), [{
        id: 'TC-002',
        title: '优惠券核销',
        business_path: ['订单系统', '优惠券'],
        steps: ['使用优惠券'],
        expected: ['1. 优惠金额生效。'],
        source: '需求乙',
      }]);
      const w1 = plan.write(pid, d1, { requirement: '需求甲', root: ws2.root });
      const w2 = plan.write(pid, d2, { requirement: '需求乙', root: ws2.root });

      const r1 = await deliverables.planReceipt(pid, {
        sourcePath: w1.delivery_excel,
        requirement: '需求甲',
        force: false,
        root: ws2.root,
        deliveryDir: ws2.devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(r1.status, 'delivered');

      const dRoot = deliveryLayout.deliveryRoot(ws2.devRepo, ws2.root);
      const untrackedSubWb = join(dRoot, '需求乙', deliveryLayout.WORKBOOK_NAME);
      mkdirSync(join(dRoot, '需求乙'), { recursive: true });
      const sentinelBytes = Buffer.from('SENTINEL-UNTRACKED-WORKBOOK-CONTENT-B', 'utf8');
      writeFileSync(untrackedSubWb, sentinelBytes);

      // Even when --overwrite-delivery (force: true) is passed for the new requirement, the pre-existing workbook must NOT be replaced.
      const r2Force = await deliverables.planReceipt(pid, {
        sourcePath: w2.delivery_excel,
        requirement: '需求乙',
        force: true,
        root: ws2.root,
        deliveryDir: ws2.devRepo,
        deps: { deliveryLayout },
      });
      assert.equal(r2Force.status, 'delivered');
      assert.deepEqual(readFileSync(untrackedSubWb), sentinelBytes, 'pre-existing untracked workbook must never be overwritten even with force=true');
      assert.notEqual(r2Force.destination, untrackedSubWb);
      assert.ok(existsSync(r2Force.destination), 'new requirement workbook should be written to a non-colliding folder');
      assert.ok(existsSync(join(dRoot, '需求甲', deliveryLayout.WORKBOOK_NAME)), 'requirement 1 workbook should migrate cleanly');
    });
  } finally {
    rmSync(ws2.folder, { recursive: true, force: true });
  }
});
