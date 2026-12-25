import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveBudgetTier, simulateBudgetTier } from '../../plugin/context-budget.mts';
import {
  compactionCheckpoint,
  projectCheckpointForPhase,
  simulateCompactionRecovery,
} from '../../plugin/host-compaction.mts';
import { mergeLifecycleState } from '../../plugin/host-journal.mts';
import { HostService } from '../../plugin/host-service.mts';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as plan from '../../skills/autoskill/app/autoskill/plan.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import {
  handleDesignAppend,
  handleDesignGenerate,
  handleDesignReview,
} from '../../skills/autoskill/app/autoskill/server/coverage-routes.mts';
import * as testScope from '../../skills/autoskill/app/autoskill/test-scope.mts';
import type { CaseLineageEntry } from '../../skills/autoskill/app/autoskill/testing/completion-gate.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { removeTestWorkspace } from '../support/tear-runner.mts';

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string for ${label}`);
  }
  return value;
}

function errCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function withTempWorkspace<T>(fn: (root: string) => T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'as-lc-gate-'));
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = root;
  try {
    database.init(root);
    return await paths.withWorkspace(root, () => fn(root));
  } finally {
    if (prevWs === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_WORKSPACE');
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWs;
    }
    await removeTestWorkspace(root);
  }
}

function buildFiveCases() {
  return Array.from({ length: 5 }, (_, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    return {
      case_id: `TC-${num}`,
      feature_id: 'F-001',
      scenario_id: `S-${num}`,
      module: '商品管理',
      title: `商品库存边界校验用例 ${num}`,
      preconditions: '管理员已登录后台',
      steps: [`输入商品库存测试值 #${num} 并提交保存`],
      expected: [`系统按业务规则持久化或校验库存 #${num}`],
    };
  });
}

void describe('Agent 03 Acceptance — 9-State Lifecycle, Design Persistence/Idempotency, Isolation, Hard Gates & Compaction', () => {
  void it('1-4. persists design.append 5 items to SQLite, enforces request idempotency & content dedup, and survives process restart', () =>
    withTempWorkspace((root) => {
      const proj = projects.create('shop-persist', 'https://shop.example.test', 'shop', null, root);
      const projId = requireString(proj.id, 'proj.id');
      const fiveCases = buildFiveCases();

      // 1. First design.append appends 5 cases -> SQLite task_lifecycles stores 5 cases.
      const first = handleDesignAppend(
        projId,
        {
          idempotency_key: 'idem-append-001',
          features: [{ feature_id: 'F-001', module: '商品管理', name: '商品库存维护' }],
          cases: fiveCases,
        },
        'task-001',
      );
      assert.equal(first.appended, 5);
      assert.equal(first.total_cases, 5);
      assert.equal(first.design_version, 1);
      assert.equal(first.idempotent_replay, false);
      const v1Hash = requireString(first.design_hash, 'first.design_hash');
      assert.match(v1Hash, /^[0-9a-f]{64}$/);

      const sqlRow = database.one(
        'SELECT phase, design_version, design_hash, state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ?',
        [projId, 'task-001'],
        root,
      );
      assert.ok(sqlRow, 'SQLite task_lifecycles row must exist');
      assert.equal(sqlRow.design_version, 1);
      assert.equal(sqlRow.design_hash, v1Hash);
      const parsedState = JSON.parse(requireString(sqlRow.state_json, 'sqlRow.state_json')) as {
        design: { cases: unknown[] };
      };
      assert.equal(parsedState.design.cases.length, 5);

      // 2. Retry with identical idempotency_key -> no duplicate write, design_version unchanged.
      const retry = handleDesignAppend(
        projId,
        {
          idempotency_key: 'idem-append-001',
          features: [{ feature_id: 'F-001', module: '商品管理', name: '商品库存维护' }],
          cases: fiveCases,
        },
        'task-001',
      );
      assert.equal(retry.idempotent_replay, true);
      assert.equal(retry.design_version, 1);
      assert.equal(retry.design_hash, v1Hash);
      assert.equal(testingMod.getDesignPlan(projId, 'task-001').cases.length, 5);

      // 3. New request submitting identical content -> net appended === 0, design_version & design_hash unchanged.
      const dedup = handleDesignAppend(
        projId,
        {
          idempotency_key: 'idem-append-002',
          cases: fiveCases.map((item) => ({ ...item })),
        },
        'task-001',
      );
      assert.equal(dedup.idempotent_replay, false);
      assert.equal(dedup.appended, 0);
      assert.equal(dedup.duplicates, 5);
      assert.equal(dedup.design_version, 1);
      assert.equal(dedup.design_hash, v1Hash);

      // 4. Simulated process restart -> fresh Node child process reads 100% identical version, items, and hash.
      const probeScript = join(root, 'restart-probe.mjs');
      writeFileSync(
        probeScript,
        [
          `import * as database from '${pathToFileURL(join(process.cwd(), 'skills/autoskill/app/autoskill/database.mts')).href}';`,
          `import * as paths from '${pathToFileURL(join(process.cwd(), 'skills/autoskill/app/autoskill/paths.mts')).href}';`,
          `import * as testingMod from '${pathToFileURL(join(process.cwd(), 'skills/autoskill/app/autoskill/testing/index.mts')).href}';`,
          'const root = process.argv[2];',
          'const pid = process.argv[3];',
          'database.init(root);',
          'const out = paths.withWorkspace(root, () => ({',
          "  lc: testingMod.getLifecycle(pid, 'task-001'),",
          "  dp: testingMod.getDesignPlan(pid, 'task-001'),",
          '}));',
          'process.stdout.write(JSON.stringify(out));',
        ].join('\n'),
        'utf8',
      );
      const stdout = execFileSync(process.execPath, [probeScript, root, projId], {
        encoding: 'utf8',
        env: { ...process.env, AUTOSKILL_WORKSPACE: root },
      });
      const restarted = JSON.parse(stdout) as {
        lc: { design_version: number; design_hash: string };
        dp: { design_version: number; design_hash: string; cases: Array<{ case_id: string }> };
      };
      assert.equal(restarted.lc.design_version, 1);
      assert.equal(restarted.lc.design_hash, v1Hash);
      assert.equal(restarted.dp.design_version, 1);
      assert.equal(restarted.dp.design_hash, v1Hash);
      assert.deepEqual(
        restarted.dp.cases.map((c) => c.case_id),
        ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005'],
      );
    }));

  void it('5. isolates concurrent multi-session / multi-task lifecycles and design plans on the same project_id', () =>
    withTempWorkspace((root) => {
      const proj = projects.create('shop-iso', 'https://iso.example.test', 'shop', null, root);
      const projId = requireString(proj.id, 'proj.id');

      handleDesignAppend(
        projId,
        {
          idempotency_key: 't1-k1',
          features: [{ feature_id: 'F-A', module: '订单', name: '创建订单' }],
          scenarios: [
            {
              scenario_id: 'F-A.EQ.VALID_1',
              feature_id: 'F-A',
              method: 'equivalence_partitioning',
              title: '有效下单',
              expected: '创建成功',
            },
          ],
          cases: [
            {
              case_id: 'TC-A01',
              feature_id: 'F-A',
              scenario_id: 'F-A.EQ.VALID_1',
              module: '订单',
              title: '有效下单',
              preconditions: '已登录',
              steps: ['提交订单'],
              expected: ['订单创建成功'],
            },
          ],
        },
        'task-001',
      );
      const rev1 = handleDesignReview(
        projId,
        { freeze: true, require_inventory: false },
        'task-001',
      );
      assert.equal(rev1.approved, true);
      testingMod.transitionLifecycle(projId, testingMod.PHASES.EXECUTING, 'task-001');

      handleDesignAppend(
        projId,
        {
          idempotency_key: 't2-k1',
          features: [{ feature_id: 'F-B', module: '退款', name: '申请退款' }],
          cases: [
            {
              case_id: 'TC-B01',
              feature_id: 'F-B',
              scenario_id: 'S-B1',
              module: '退款',
              title: '全额退款',
              preconditions: '已支付',
              steps: ['发起退款'],
              expected: ['退款成功'],
            },
            {
              case_id: 'TC-B02',
              feature_id: 'F-B',
              scenario_id: 'S-B2',
              module: '退款',
              title: '超额退款拦截',
              preconditions: '已支付',
              steps: ['输入超额金额'],
              expected: ['提示金额非法'],
            },
          ],
        },
        'task-002',
      );

      const lc1 = testingMod.getLifecycle(projId, 'task-001');
      const lc2 = testingMod.getLifecycle(projId, 'task-002');
      const dp1 = testingMod.getDesignPlan(projId, 'task-001');
      const dp2 = testingMod.getDesignPlan(projId, 'task-002');

      assert.equal(lc1.phase, testingMod.PHASES.EXECUTING);
      assert.equal(lc2.phase, testingMod.PHASES.DESIGNING);
      assert.notEqual(lc1.design_hash, lc2.design_hash);
      assert.deepEqual(
        dp1.cases.map((c) => c.case_id),
        ['TC-A01'],
      );
      assert.deepEqual(
        dp2.cases.map((c) => c.case_id),
        ['TC-B01', 'TC-B02'],
      );

      // CLI plan.write multi-session isolation on the same project_id
      const file1 = join(root, 'plan-t1.json');
      const file2 = join(root, 'plan-t2.json');
      writeFileSync(
        file1,
        JSON.stringify([
          {
            id: 'TC-P1',
            module: '订单',
            title: '任务1计划',
            preconditions: '已登录',
            steps: '查询订单',
            expected: '展示订单',
          },
        ]),
      );
      writeFileSync(
        file2,
        JSON.stringify([
          {
            id: 'TC-P2A',
            module: '退款',
            title: '任务2计划A',
            preconditions: '已登录',
            steps: '查询退款',
            expected: '展示退款',
          },
          {
            id: 'TC-P2B',
            module: '退款',
            title: '任务2计划B',
            preconditions: '已登录',
            steps: '筛选退款',
            expected: '筛选正确',
          },
        ]),
      );
      const w1 = plan.write(projId, file1, { session: 'cli-task-1', root });
      const w2 = plan.write(projId, file2, { session: 'cli-task-2', root });
      assert.notEqual(w1.skill, w2.skill);
      assert.notEqual(w1.task_id, w2.task_id);
    }));

  void it('6. enforces design-before-execution gates across browser/DSH/caseSubmission/CLI and invalidates stale design_version evidence', async () => {
    await withTempWorkspace(async (root) => {
      const proj = projects.create('shop-gate', 'https://gate.example.test', 'shop', null, root);
      const projId = requireString(proj.id, 'proj.id');

      // Post-hoc --design is rejected with Chinese "禁止" and "--design"
      assert.throws(
        () => testingMod.assertNoPostHocDesign('{"module":"订单","steps":["点击"],"expected":"成功"}'),
        (err) => /禁止/.test(errMessage(err)) && /--design/.test(errMessage(err)),
      );

      // First-time case selection at record stop is rejected
      assert.throws(
        () =>
          testingMod.assertFormalRecordingStop({
            rec: { project_id: projId, session_id: 'task-gate', steps: [{ action: 'click' }] },
            startBoundCase: null,
            planCase: 'TC-001',
          }),
        (err) =>
          errCode(err) === 'POST_HOC_CASE_SELECTION_FORBIDDEN'
          && /禁止在录制结束时才首次选择用例编号/.test(errMessage(err)),
      );

      // Before freeze: exploration & login allowed, formal business write blocked in browserDraft and HostService
      assert.equal(
        browserDraft.assertFormalBrowserWriteAllowed(['snapshot'], {
          projectId: projId,
          taskSessionId: 'task-gate',
          root,
        }).mode,
        'explore',
      );
      assert.equal(
        browserDraft.assertFormalBrowserWriteAllowed(
          ['fill', 'input[type="password"]', 'secret123'],
          {
            projectId: projId,
            taskSessionId: 'task-gate',
            root,
          },
        ).mode,
        'login',
      );
      assert.throws(
        () =>
          browserDraft.assertFormalBrowserWriteAllowed(['click', 'testid=submit-order'], {
            projectId: projId,
            taskSessionId: 'task-gate',
            root,
          }),
        (err) => errCode(err) === 'DESIGN_NOT_FROZEN' && /禁止/.test(errMessage(err)),
      );

      // HostService.browser intercepts unfrozen business write before sending /api/browser/raw,
      // and passes through once remote /lifecycle reports READY + frozen design_hash.
      let rawBrowserCalls = 0;
      let remoteFrozen = false;
      const hostSvc = new HostService(
        { origin: 'http://127.0.0.1:19999', workspace: join(root, 'host-journal') },
        {
          fetch: (url) => {
            const u = String(url);
            if (u.includes('/api/browser/raw')) {
              rawBrowserCalls += 1;
              return Promise.resolve(
                new Response(JSON.stringify({ ok: true, data: { changes: [] } }), { status: 200 }),
              );
            }
            if (u.includes('/lifecycle')) {
              const payload = remoteFrozen
                ? {
                    phase: 'READY',
                    design_version: 1,
                    design_hash: 'sha256-frozen-1',
                    frozen_at: '2026-12-12T00:00:00Z',
                  }
                : { phase: 'DISCOVERING', design_version: 0, design_hash: '' };
              return Promise.resolve(
                new Response(JSON.stringify(payload), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                }),
              );
            }
            return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
          },
        },
      );
      hostSvc.rememberBinding('host-s1', { project_id: projId });
      await assert.rejects(
        () => hostSvc.browser('host-s1', { args: ['click', 'testid=create-product'] }),
        (err) => errCode(err) === 'DESIGN_NOT_FROZEN' && /禁止/.test(errMessage(err)),
      );
      assert.equal(rawBrowserCalls, 0);

      remoteFrozen = true;
      const allowedBrowser = await hostSvc.browser('host-s1', {
        args: ['click', 'testid=create-product'],
      });
      assert.equal(allowedBrowser.ok, true);
      assert.equal(rawBrowserCalls, 1);

      // Unfrozen formal caseSubmission.submit is blocked before staging/saving
      await assert.rejects(
        () =>
          caseSubmission.submit(
            projId,
            {
              kind: 'api',
              no_login: true,
              title: '未冻结直接提交接口用例',
              module: '商品',
              method: 'POST',
              path: '/api/products',
              preconditions: '已登录',
              steps: ['调用创建商品接口'],
              expected: ['返回 201'],
              assertions: { status: 201 },
              task_id: 'task-gate',
            },
            { root },
          ),
        (err) => errCode(err) === 'DESIGN_NOT_FROZEN',
      );

      // Exploratory recording cannot be packaged into formal case
      await assert.rejects(
        () =>
          caseSubmission.submit(
            projId,
            {
              kind: 'api',
              no_login: true,
              mode: 'explore',
              title: '探索包装正式用例',
              module: '商品',
              method: 'GET',
              path: '/api/products',
              preconditions: '已登录',
              steps: ['查看商品'],
              expected: ['返回 200'],
              assertions: { status: 200 },
              task_id: 'task-gate',
            },
            { root },
          ),
        (err) => errCode(err) === 'EXPLORATION_PACKAGING_FORBIDDEN',
      );

      // DSH end-to-end draft flow: pre-freeze exploratory nav clicks are cleared on design.review(freeze:true)
      // so post-freeze formal steps compile & submit cleanly!
      browserDraft.recordRawStep('dsh-flow', ['open', 'https://gate.example.test/products'], {
        projectId: projId,
        hostSessionId: 'task-gate',
        root,
      });
      browserDraft.recordRawStep('dsh-flow', ['click', 'link=商品管理'], {
        found: { role: 'link', href: 'https://gate.example.test/products' },
        projectId: projId,
        hostSessionId: 'task-gate',
        root,
      });
      assert.equal(browserDraft.readDraft('dsh-flow', { root }).steps.length, 1);

      handleDesignAppend(
        projId,
        {
          idempotency_key: 'gate-v1',
          features: [{ feature_id: 'F-001', module: '商品', name: '商品管理' }],
          scenarios: [
            { scenario_id: 'F-001.EQ.1', feature_id: 'F-001', method: 'equivalence_partitioning', title: '新增商品', expected: '201' },
            { scenario_id: 'F-001.EQ.2', feature_id: 'F-001', method: 'equivalence_partitioning', title: '查询商品', expected: '200' },
          ],
          cases: [
            {
              case_id: 'TC-001',
              feature_id: 'F-001',
              scenario_id: 'F-001.EQ.1',
              module: '商品',
              title: '新增商品',
              preconditions: '已登录',
              steps: ['提交新增商品'],
              expected: ['返回 201'],
            },
            {
              case_id: 'TC-002',
              feature_id: 'F-001',
              scenario_id: 'F-001.EQ.2',
              module: '商品',
              title: '查询商品',
              preconditions: '已登录',
              steps: ['查询商品列表'],
              expected: ['返回 200'],
            },
          ],
        },
        'task-gate',
      );
      const v1Rev = handleDesignReview(
        projId,
        { freeze: true, require_inventory: false },
        'task-gate',
      );
      assert.equal(v1Rev.approved, true);
      assert.equal(v1Rev.design_version, 1);
      // Pre-freeze exploratory steps were cleared while preserving context URL
      assert.equal(browserDraft.readDraft('dsh-flow', { root }).steps.length, 0);

      const opts = { projectId: projId, taskSessionId: 'task-gate', root };
      const bind = (id: string) => browserDraft.planOpenMetadata('bound', id, opts);
      assert.throws(() => bind('TC-999'), { code: 'UNKNOWN_DESIGN_CASE' });
      const open = ['open', 'https://gate.example.test/products'];
      browserDraft.recordRawStep('bound', open, { ...opts, ...bind('TC-002') });
      browserDraft.recordRawStep('bound', ['click', 'link=商品管理'], { ...opts, found: { role: 'link' } });
      const bound = browserDraft.readDraft('bound', { root });
      assert.equal(bound.design_id, 'TC-002');
      assert.equal(bound.steps[0]?.mode, 'execute');
      assert.throws(() => bind('TC-001'), /草稿/);
      assert.throws(() => browserDraft.compileDraftSteps(bound, { caseId: 'TC-001' }), /TC-002/);
      browserDraft.clearDraft('bound', { keepContext: true, root });
      const cleared = browserDraft.readDraft('bound', { root });
      assert.equal(cleared.design_id, '');
      assert.equal(cleared.design_hash, '');
      assert.equal(cleared.mode, '');

      browserDraft.recordRawStep('dsh-flow', ['fill', 'testid=product-name', '苹果'], {
        projectId: projId,
        taskSessionId: 'task-gate',
        root,
      });
      browserDraft.appendStep(
        'dsh-flow',
        {
          assertion: 'contains',
          locators: [{ by: 'testid', value: 'toast' }],
          expected: '保存成功',
          oracle: { source: 'explicit' },
          recording_result: { passed: true, actual: '保存成功' },
        },
        { projectId: projId, taskSessionId: 'task-gate', root },
      );
      const compiled = browserDraft.compileDraftSteps(
        browserDraft.readDraft('dsh-flow', { root }),
      );
      assert.equal(compiled.actions.length, 1);
      assert.equal(compiled.assertions.length, 1);

      const stagedOk = await caseSubmission.submit(
        projId,
        {
          case_id: 'TC-001',
          kind: 'api',
          no_login: true,
          title: '新增商品',
          module: '商品',
          method: 'POST',
          path: '/api/products',
          preconditions: '已登录',
          steps: ['提交新增商品'],
          expected: ['返回 201'],
          assertions: { status: 201 },
          task_id: 'task-gate',
        },
        { root },
      );
      assert.ok(stagedOk.candidate_id);

      // Record v1 verification for TC-001 and TC-002, then rollback EXECUTING -> DESIGNING and modify TC-001 only
      const v1Hash = v1Rev.design_hash;
      testingMod.transitionLifecycle(projId, testingMod.PHASES.EXECUTING, 'task-gate');
      testingMod.recordCaseVerification(
        projId,
        'TC-001',
        { status: 'Pass', designVersion: 1, designHash: v1Hash },
        'task-gate',
      );
      testingMod.recordCaseVerification(
        projId,
        'TC-002',
        { status: 'Pass', designVersion: 1, designHash: v1Hash },
        'task-gate',
      );
      assert.equal(
        testingMod.isCaseEvidenceValid(projId, 'TC-001', { designVersion: 1 }, 'task-gate'),
        true,
      );
      assert.equal(
        testingMod.isCaseEvidenceValid(projId, 'TC-002', { designVersion: 1 }, 'task-gate'),
        true,
      );

      testingMod.transitionLifecycle(projId, testingMod.PHASES.DESIGNING, 'task-gate');
      const v2 = testingMod.freezeDesignPlan(
        projId,
        {
          features: [{ feature_id: 'F-001', module: '商品', name: '商品管理' }],
          cases: [
            {
              case_id: 'TC-001',
              feature_id: 'F-001',
              scenario_id: 'F-001.EQ.1',
              module: '商品',
              title: '新增商品（升级库存扣减校验）',
              preconditions: '已登录',
              steps: ['提交新增商品并核对初始库存'],
              expected: ['返回 201 且库存字段为 10'],
            },
            {
              case_id: 'TC-002',
              feature_id: 'F-001',
              scenario_id: 'F-001.EQ.2',
              module: '商品',
              title: '查询商品',
              preconditions: '已登录',
              steps: ['查询商品列表'],
              expected: ['返回 200'],
            },
            {
              case_id: 'TC-003',
              feature_id: 'F-001',
              scenario_id: 'S-003',
              module: '商品',
              title: '新弹窗折扣设置',
              preconditions: '已登录',
              steps: ['设置折扣'],
              expected: ['折扣生效'],
            },
          ],
        },
        { taskId: 'task-gate', root },
      );
      assert.equal(v2.design_version, 2);
      assert.notEqual(v2.design_hash, v1Hash);

      // Unchanged TC-002 retains valid v1 evidence; modified TC-001 invalidates old v1 evidence!
      assert.equal(
        testingMod.isCaseEvidenceValid(projId, 'TC-002', { designVersion: 1 }, 'task-gate'),
        true,
      );
      assert.equal(
        testingMod.isCaseEvidenceValid(projId, 'TC-001', { designVersion: 1 }, 'task-gate'),
        false,
      );

      // Completion gate blocks if TC-001 only presents old v1 execution evidence
      const gate = testingMod.evaluateCompletionGate({
        currentDesignVersion: v2.design_version,
        currentDesignHash: v2.design_hash,
        caseLineage: testingMod.getDesignPlan(projId, 'task-gate').case_lineage as Record<string, CaseLineageEntry>,
        executions: [
          { case_id: 'TC-001', status: 'Pass', design_version: 1, design_hash: v1Hash, cold_replay: true, expected: '返回 201' },
          { case_id: 'TC-002', status: 'Pass', design_version: 1, design_hash: v1Hash, cold_replay: true, expected: '返回 200' },
          { case_id: 'TC-003', status: 'Pass', design_version: 2, design_hash: v2.design_hash, cold_replay: true, expected: '折扣生效' },
        ],
      });
      assert.equal(gate.can_complete, false);
      assert.ok(gate.blocker_codes.includes('STALE_DESIGN_VERSION_EVIDENCE'));
      assert.deepEqual(gate.summary.stale_version_cases, ['TC-001']);

      // Submitting TC-001 with stale design_version=1 is rejected
      await assert.rejects(
        () =>
          caseSubmission.submit(
            projId,
            {
              case_id: 'TC-001',
              design_version: 1,
              kind: 'api',
              no_login: true,
              title: '新增商品（旧版结果冒充）',
              module: '商品',
              method: 'POST',
              path: '/api/products',
              preconditions: '已登录',
              steps: ['提交新增商品'],
              expected: ['返回 201'],
              assertions: { status: 201 },
              task_id: 'task-gate',
            },
            { root },
          ),
        (err) => errCode(err) === 'DESIGN_VERSION_MISMATCH',
      );
    });
  });

  void it('7. recovers lifecycle, frozen cases, failed cases, and write receipts with minimal stage projection across 128K / 256K / 1M tiers', () => {
    const events = [
      {
        project_id: 'shop',
        task_id: 'task-compact-01',
        operation: 'design.append',
        request_id: 'req-da-1',
        lifecycle: {
          phase: 'DESIGNING',
          design_version: 1,
          design_hash: 'sha256-v1',
          next_pending_feature: 'F-ORDER',
        },
        frozen_case_ids: Array.from(
          { length: 20 },
          (_, i) => `TC-${String(i + 1).padStart(3, '0')}`,
        ),
      },
      {
        project_id: 'shop',
        task_id: 'task-compact-01',
        operation: 'design.review',
        request_id: 'req-dr-1',
        lifecycle: {
          phase: 'EXECUTING',
          design_version: 1,
          design_hash: 'sha256-v1',
          active_case_id: 'TC-004',
          coverage_summary: { total_features: 20, covered_features: 3 },
        },
        failed_cases: [
          { case_id: 'TC-002', reason: '库存扣减后未持久化' },
          { case_id: 'TC-003', reason: '负数金额未拦截' },
        ],
      },
      {
        project_id: 'shop',
        task_id: 'task-compact-01',
        operation: 'case.submit',
        request_id: 'req-cs-3',
        resolved_case_ids: ['TC-002'],
      },
    ];

    for (const tierInput of [128_000, 256_000, 1_000_000]) {
      const tierKey = resolveBudgetTier(tierInput);
      const simBudget = simulateBudgetTier(tierKey, { usedRatio: 0.25 });
      assert.equal(simBudget.degraded, false);

      const recovered = simulateCompactionRecovery(events, { tier: tierKey });
      const projected = recovered.projected;
      assert.ok(projected, 'recovered.projected must be present');
      assert.equal(projected.project_id, 'shop');
      assert.equal(projected.task_id, 'task-compact-01');
      assert.equal(projected.phase, 'EXECUTING');
      assert.equal(projected.design_version, 1);
      assert.equal(projected.design_hash, 'sha256-v1');
      assert.equal(projected.frozen_cases_total, 20);
      const frozenCaseIds = Array.isArray(projected.frozen_case_ids) ? projected.frozen_case_ids : [];
      assert.ok(frozenCaseIds.length <= recovered.budget.frozenCases);
      const failedCases = Array.isArray(projected.failed_cases)
        ? (projected.failed_cases as Array<{ case_id?: unknown }>)
        : [];
      assert.deepEqual(
        failedCases.map((f) => f.case_id),
        ['TC-003'],
      );
      const writeReceipts = Array.isArray(projected.write_receipts)
        ? (projected.write_receipts as Array<{ key?: unknown }>)
        : [];
      assert.deepEqual(
        writeReceipts.map((r) => r.key),
        ['req-da-1', 'req-dr-1', 'req-cs-3'],
      );
      assert.match(recovered.recoveryText, /\[压缩恢复状态\]/);
    }

    const full = simulateCompactionRecovery(events, { tier: '256k' }).fullCheckpoint;
    const inDesigning = projectCheckpointForPhase(
      { ...full, phase: 'DESIGNING' },
      { tier: '128k', phase: 'DESIGNING' },
    );
    assert.ok(inDesigning, 'inDesigning projection must be present');
    assert.equal(inDesigning.active_case_id, undefined);
    assert.equal(inDesigning.coverage_summary, undefined);
    assert.equal(inDesigning.next_pending_feature, 'F-ORDER');

    const inAuditing = projectCheckpointForPhase(
      { ...full, phase: 'AUDITING' },
      { tier: '128k', phase: 'AUDITING' },
    );
    assert.ok(inAuditing, 'inAuditing projection must be present');
    assert.equal(inAuditing.active_case_id, undefined);
    assert.equal(inAuditing.next_pending_feature, undefined);
    assert.deepEqual(inAuditing.coverage_summary, { total_features: 20, covered_features: 3 });
  });

  void it('supports design replace/remove, validate-equals-commit freeze, preview flag, honest scope.set, and authoritative frozen_case_ids replacement', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('design-deadlock-fix', 'https://example.test/agents', 'agents', null, root);
      const pid = requireString(proj.id, 'proj.id');
      inventoryMod.upsertAsset(
        pid,
        'page',
        { page_id: 'p-1', route_pattern: '/agents', url: 'https://example.test/agents' },
        { root },
      );
      inventoryMod.upsertAsset(
        pid,
        'feature',
        { feature_id: 'F-1', page_id: 'p-1', name: '智能体CRUD', category: 'action' },
        { root },
      );

      // 1. design.generate({}) is preview-only and must report persisted: false
      const preview = handleDesignGenerate(pid, {}, 'sess-dl');
      assert.equal(preview.persisted, false);

      // 2. Append 3 cases then remove 1 by ID
      const a1 = handleDesignAppend(
        pid,
        {
          features: [{ feature_id: 'F-1', name: '智能体CRUD' }],
          scenarios: [
            { scenario_id: 'S-1', feature_id: 'F-1', title: '搜索列表主流程', expected: ['结果匹配'] },
            { scenario_id: 'S-2', feature_id: 'F-1', title: '非法名称校验拦截', expected: ['提示失败'] },
            { scenario_id: 'S-3', feature_id: 'F-1', title: '冗余草稿用例', expected: ['冗余'] },
          ],
          cases: [
            {
              case_id: 'TC-1',
              feature_id: 'F-1',
              scenario_id: 'S-1',
              start_url: '/agents',
              title: '搜索列表主流程',
              steps: ['1. 输入关键字搜索'],
              expected: ['1. 列表过滤为匹配项'],
            },
            {
              case_id: 'TC-2',
              feature_id: 'F-1',
              scenario_id: 'S-2',
              start_url: '/agents',
              title: '非法名称校验拦截负例',
              steps: ['1. 提交非法名称'],
              expected: ['1. 提示校验失败'],
            },
            {
              case_id: 'TC-3',
              feature_id: 'F-1',
              scenario_id: 'S-3',
              start_url: '/agents',
              title: '冗余旧草稿',
              steps: ['1. 冗余步骤'],
              expected: ['1. 冗余结果'],
            },
          ],
        },
        'sess-dl',
      );
      assert.equal(a1.total_cases, 3);

      const removed = handleDesignAppend(
        pid,
        { remove_case_ids: ['TC-3'], remove_scenario_ids: ['S-3'] },
        'sess-dl',
      );
      assert.equal(removed.total_cases, 2);
      assert.equal(removed.removed_cases, 1);
      assert.equal(removed.removed_scenarios, 1);

      // 3. Validate-equals-commit: reviewing with explicit cases + freeze:true must not resurrect old drafts
      const review = handleDesignReview(
        pid,
        {
          freeze: true,
          require_inventory: false,
          scenarios: [
            { scenario_id: 'S-10', feature_id: 'F-1', title: '最终搜索主流程', expected: ['过滤正常'] },
            { scenario_id: 'S-11', feature_id: 'F-1', title: '最终校验拦截负例', expected: ['拦截正常'] },
          ],
          cases: [
            {
              case_id: 'TC-10',
              feature_id: 'F-1',
              scenario_id: 'S-10',
              start_url: '/agents',
              title: '最终搜索主流程',
              steps: ['1. 输入关键字搜索'],
              expected: ['1. 显示匹配结果'],
            },
            {
              case_id: 'TC-11',
              feature_id: 'F-1',
              scenario_id: 'S-11',
              start_url: '/agents',
              title: '最终校验拦截负例',
              steps: ['1. 输入非法名称提交'],
              expected: ['1. 提示校验失败'],
            },
          ],
        },
        'sess-dl',
      );
      assert.equal(review.approved, true);
      const frozenPlan = testingMod.getDesignPlan(pid, { taskId: 'sess-dl', session: 'sess-dl', root });
      assert.deepEqual(
        frozenPlan.cases.map((c) => c.case_id ?? c.id),
        ['TC-10', 'TC-11'],
      );

      // 4. Honest scope.set when inventory exists + DESIGN_NOT_FROZEN does not mention scope.set
      const scopedProj = projects.create('scope-honest-inv', 'https://example.test/agents', 'agents', null, root);
      const scopedPid = requireString(scopedProj.id, 'scopedProj.id');
      inventoryMod.upsertAsset(
        scopedPid,
        'page',
        { page_id: 'p-1', route_pattern: '/agents', url: 'https://example.test/agents' },
        { root },
      );
      inventoryMod.upsertAsset(
        scopedPid,
        'feature',
        { feature_id: 'F-1', page_id: 'p-1', name: '智能体CRUD', category: 'action' },
        { root },
      );
      const scopeRes = testScope.setScope(scopedPid, ['验证搜索功能'], { root });
      assert.equal(scopeRes?.lifecycle_frozen, false);
      assert.equal(typeof scopeRes?.freeze_blocked_reason, 'string');
      assert.throws(
        () =>
          testingMod.assertFormalRecordingStart({
            projectId: scopedPid,
            taskId: 'sess-inv',
            session: 'sess-inv',
            caseId: 'TC-1',
            root,
          }),
        (err: unknown) => {
          assert.equal(errCode(err), 'DESIGN_NOT_FROZEN');
          assert.equal(errMessage(err).includes('scope.set'), false);
          return true;
        },
      );
    });

    // 5. Authoritative frozen_case_ids replacement across host-journal & host-compaction with version guard
    const baseState = {
      project_id: 'p1',
      design_version: 2,
      frozen_case_ids: ['TC-OLD-1', 'TC-OLD-2', 'TC-OLD-3'],
    };
    const replaced = mergeLifecycleState(baseState, {
      project_id: 'p1',
      design_version: 3,
      frozen_case_ids: ['TC-NEW-1'],
      replace_frozen_case_ids: true,
    });
    assert.deepEqual(replaced?.frozen_case_ids, ['TC-NEW-1']);

    const staleIgnored = mergeLifecycleState(replaced, {
      project_id: 'p1',
      design_version: 1,
      frozen_case_ids: ['TC-STALE'],
      replace_frozen_case_ids: true,
    });
    assert.deepEqual(staleIgnored?.frozen_case_ids, ['TC-NEW-1']);

    const unionDefault = mergeLifecycleState(baseState, {
      project_id: 'p1',
      design_version: 3,
      frozen_case_ids: ['TC-EXTRA'],
    });
    assert.deepEqual(unionDefault?.frozen_case_ids, ['TC-OLD-1', 'TC-OLD-2', 'TC-OLD-3', 'TC-EXTRA']);

    const priorCp = {
      project_id: 'p1',
      design_version: 2,
      frozen_case_ids: ['TC-OLD-1', 'TC-OLD-2', 'TC-OLD-3'],
      frozen_cases_total: 3,
    };
    const replacedCp = compactionCheckpoint(
      {
        project_id: 'p1',
        design_version: 3,
        frozen_case_ids: ['TC-NEW-1'],
        replace_frozen_case_ids: true,
      },
      priorCp,
    );
    assert.deepEqual(replacedCp?.frozen_case_ids, ['TC-NEW-1']);
    assert.equal(replacedCp?.frozen_cases_total, 1);

    const staleCp = compactionCheckpoint(
      {
        project_id: 'p1',
        design_version: 1,
        frozen_case_ids: ['TC-STALE'],
        replace_frozen_case_ids: true,
      },
      replacedCp,
    );
    assert.deepEqual(staleCp?.frozen_case_ids, ['TC-NEW-1']);
    assert.equal(staleCp?.frozen_cases_total, 1);
  });
});
