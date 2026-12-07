import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as coverage from '../skills/autoskill/app/autoskill/coverage.mjs';
import * as dataRefs from '../skills/autoskill/app/autoskill/data-refs.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as observedTestIds from '../skills/autoskill/app/autoskill/observed-testids.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_CLI = join(ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'main.mjs');

async function runCli(args, env, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [MAIN_CLI, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout || '',
      stderr: error.stderr || '',
    };
  }
}

test('requiredScenarios expands missing scenario types across feature kinds', () => {
  const inputMissing = coverage.requiredScenarios({
    id: 'F1',
    kind: 'input',
    rules: '1-99',
    scenarios: [{ id: 'F1-S1', type: '正常', name: '输入2' }],
  });
  assert.deepEqual(inputMissing.map((m) => m.key), ['F1:无效', 'F1:边界']);

  const enumMissing = coverage.requiredScenarios({
    id: 'F2',
    kind: '枚举',
    options: ['支付宝', '微信', '货到付款'],
    scenarios: [{ id: 'F2-S1', type: '选项', option: '支付宝', name: '选支付宝' }],
  });
  assert.deepEqual(enumMissing.map((m) => m.key), ['F2:选项:微信', 'F2:选项:货到付款']);

  const toggleMissing = coverage.requiredScenarios({
    id: 'F3',
    kind: 'toggle',
    scenarios: [{ id: 'F3-S1', type: '开启', name: '开启开关' }],
  });
  assert.deepEqual(toggleMissing.map((m) => m.key), ['F3:关闭']);

  const actionMissing = coverage.requiredScenarios({
    id: 'F4',
    kind: 'action',
    scenarios: [{ id: 'F4-S1', type: '成功', name: '提交成功' }],
  });
  assert.deepEqual(actionMissing.map((m) => m.key), ['F4:失败']);

  const permMissing = coverage.requiredScenarios({
    id: 'F5',
    kind: 'permission',
    scenarios: [{ id: 'F5-S1', type: '正常', name: '管理员访问' }],
  });
  assert.deepEqual(permMissing.map((m) => m.key), ['F5:无权限']);
});

test('coverage.evaluate computes gaps, supports kind/name aliases, and rejects unknown scenario type', () => {
  const payload = {
    features: [
      {
        id: 'F01',
        module: '购物车',
        name: '修改数量',
        kind: 'input',
        controls: ['数量', 'cart-qty'],
        rules: '1-99',
        scenarios: [
          { id: 'F01-S1', type: '正常', name: '合法输入2' },
          { id: 'F01-S2', type: '无效', name: '输入0' },
          { id: 'F01-S3', type: '边界', name: '输入99' },
        ],
      },
      {
        id: 'F02',
        module: '购物车',
        name: '提交订单',
        kind: 'action',
        controls: ['去结算'],
        scenarios: [
          { id: 'F02-S1', type: '成功', name: '正常下单' },
        ],
      },
      {
        id: 'F03',
        module: '设置',
        name: '自动保存开关',
        kind: 'toggle',
        controls: ['自动保存'],
        scenarios: [
          { id: 'F03-S1', kind: '开启', name: '开启自动保存' },
          { id: 'F03-S2', kind: '关闭', name: '关闭自动保存' },
        ],
      },
    ],
    cases: [
      { id: 'TC-1', scenario: 'F01-S1', title: '修改数量为2', steps: ['填写 数量 2'], expected: ['总价同步'] },
      { id: 'TC-2', scenario: 'F01-S2', title: '空值/负数/字符拦截', steps: ['填写 0'], expected: ['提示无效'] },
      { id: 'TC-3', scenario: 'F01-S3', title: '边界99校验', steps: ['填写 99'], expected: ['允许提交'] },
      { id: 'TC-4', scenario: 'F02-S1', title: '去结算下单', steps: ['点击 去结算'], expected: ['创建订单'] },
      { id: 'TC-5', scenario: 'F03-S1', title: '开启自动保存', steps: ['打开开关'], expected: ['状态开启'] },
      { id: 'TC-6', scenario: 'F03-S2', title: '关闭自动保存', steps: ['关闭开关'], expected: ['状态关闭'] },
    ],
    out_of_scope: [
      { name: '清空购物车', reason: '本次回归不测清空按钮' },
    ],
  };
  const design = coverage.normalizeDesign(payload, { strictStructure: true });
  assert.equal(design.out_of_scope[0].target, '清空购物车');
  assert.equal(design.scenarios.find((s) => s.id === 'F03-S1').type, '开启');
  const observed = {
    all_testids: ['cart-qty'],
    all_controls: [
      { route: '#/cart', role: 'spinbutton', name: '数量' },
      { route: '#/cart', role: 'button', name: '去结算' },
      { route: '#/cart', role: 'button', name: '自动保存' },
      { route: '#/cart', role: 'button', name: '清空购物车' },
      { route: '#/cart', role: 'button', name: '关闭' },
      { route: '#/cart', role: 'button', name: '×' },
      { route: '#/cart', role: 'button', name: '优惠券兑换' },
    ],
  };
  const report = coverage.evaluate(design, { observed, threshold: 0.8 });
  assert.equal(report.feature_coverage, 1);
  // 6 declared scenarios + 1 missing required (F02:失败) = 7 total; 6 covered => 0.8571
  assert.equal(report.scenario_coverage, 0.8571);
  // Noise controls ('关闭', '×') excluded => 5 controls remain; 4 attributed (数量, 去结算, 自动保存, out_of_scope 清空购物车), 1 unattributed (优惠券兑换) => 0.8
  assert.equal(report.control_attribution, 0.8);
  assert.deepEqual(report.unattributed_controls.map((c) => c.name), ['优惠券兑换']);
  assert.equal(report.granularity_warnings.length, 1);
  assert.ok(report.warnings.some((w) => w.includes('TC-2')));
  assert.equal(report.passed, false);

  assert.throws(
    () => coverage.normalizeScenarioType('未知类型'),
    /不支持的场景类型.*正常.*无效.*边界/,
  );
});

test('CLI plan write blocks incomplete coverage (exit 2), accepts complete or out_of_scope designs, and supports plan coverage', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-cov-cli-'));
  try {
    const ws = join(tmp, 'ws');
    const skillDir = join(tmp, 'case-skill');
    mkdirSync(ws, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    const env = {
      AUTOSKILL_WORKSPACE: ws,
      AUTOSKILL_CASE_SKILL: skillDir,
      AUTOSKILL_DELIVERY_DIR: join(tmp, 'deliveries'),
      AUTOSKILL_WORKFLOW_BINDING: '',
    };
    const pid = 'cov-shop';
    await paths.withWorkspace(ws, () => projects.create('覆盖率测试商城', 'http://127.0.0.1:9999/', '', pid, ws));

    // 1. Legacy array must be rejected on both normal write and --draft-markdown
    const legacyFile = join(tmp, 'legacy.json');
    writeFileSync(legacyFile, JSON.stringify([{ id: 'TC-1', title: '旧格式用例', steps: ['1. 打开首页'], expected: ['1. 显示首页'] }]), 'utf8');

    const rejNormal = await runCli(['--session', 'cov-s1', 'plan', 'write', pid, '--file', legacyFile], env, tmp);
    assert.notEqual(rejNormal.code, 0);
    assert.match(rejNormal.stderr + rejNormal.stdout, /三级结构|features/);

    const rejDraft = await runCli(['--session', 'cov-s1', 'plan', 'write', pid, '--file', legacyFile, '--draft-markdown'], env, tmp);
    assert.notEqual(rejDraft.code, 0);
    assert.match(rejDraft.stderr + rejDraft.stdout, /三级结构|features/);

    // 2. Three-level design with gaps must be rejected with exit code 2 and write no plan file
    const incompleteFile = join(tmp, 'incomplete.json');
    writeFileSync(incompleteFile, JSON.stringify({
      features: [
        {
          id: 'F01',
          module: '支付',
          name: '支付方式选择',
          kind: 'enum',
          controls: ['支付方式'],
          options: ['支付宝', '微信', '货到付款'],
          scenarios: [
            { id: 'F01-S1', type: '选项', option: '支付宝', name: '选择支付宝下单' },
          ],
        },
        {
          id: 'F02',
          module: '登录',
          name: '账号登录',
          kind: 'action',
          controls: ['登录按钮'],
          scenarios: [
            { id: 'F02-S1', type: '成功', name: '正常登录成功' },
            { id: 'F02-S2', type: '失败', name: '错误密码提示' },
          ],
        },
      ],
      cases: [
        { id: 'TC-001', scenario: 'F01-S1', title: '支付宝支付成功', steps: ['选择 支付方式 支付宝'], expected: ['创建订单成功'] },
        { id: 'TC-002', scenario: 'F02-S1', title: '正常账号登录', steps: ['点击 登录按钮'], expected: ['进入首页'] },
      ],
      out_of_scope: [
        { name: '退款申请', reason: '本期仅测正向支付' },
      ],
    }), 'utf8');

    const blocked = await runCli(
      ['--session', 'cov-s1', 'plan', 'write', pid, '--file', incompleteFile, '--expected-cases', '2', '--requirement', '覆盖率验证'],
      env,
      tmp,
    );
    assert.equal(blocked.code, 2, blocked.stderr + blocked.stdout);
    assert.match(blocked.stderr + blocked.stdout, /设计覆盖不完整，已拒绝写入/);
    assert.equal(existsSync(join(skillDir, 'cases.xlsx')), false);

    // 3. Complete design with gaps documented in out_of_scope succeeds and renders matrix
    const designFile = join(tmp, 'design.json');
    writeFileSync(designFile, JSON.stringify({
      features: [
        {
          id: 'F01',
          module: '支付',
          name: '支付方式选择',
          kind: 'enum',
          controls: ['支付方式'],
          options: ['支付宝', '微信', '货到付款'],
          scenarios: [
            { id: 'F01-S1', type: '选项', option: '支付宝', name: '选择支付宝下单' },
          ],
        },
        {
          id: 'F02',
          module: '登录',
          name: '账号登录',
          kind: 'action',
          controls: ['登录按钮'],
          scenarios: [
            { id: 'F02-S1', type: '成功', name: '正常登录成功' },
            { id: 'F02-S2', type: '失败', name: '错误密码提示' },
          ],
        },
      ],
      cases: [
        { id: 'TC-001', scenario: 'F01-S1', title: '支付宝支付成功', steps: ['选择 支付方式 支付宝'], expected: ['创建订单成功'] },
        { id: 'TC-002', scenario: 'F02-S1', title: '正常账号登录', steps: ['点击 登录按钮'], expected: ['进入首页'] },
        { id: 'TC-003', scenario: 'F02-S2', title: '错误密码登录拦截', steps: ['输入错误密码点击 登录按钮'], expected: ['提示密码错误'] },
      ],
      out_of_scope: [
        { name: '退款申请', reason: '本期仅测正向支付' },
        { target: 'F01:选项:微信', reason: '本期未接微信通道' },
        { target: 'F01:选项:货到付款', reason: '本期不支持货到付款' },
      ],
    }), 'utf8');

    const written = await runCli(
      ['--session', 'cov-s1', 'plan', 'write', pid, '--file', designFile, '--expected-cases', '3', '--requirement', '覆盖率验证'],
      env,
      tmp,
    );
    assert.equal(written.code, 0, written.stderr);
    const out = JSON.parse(written.stdout);
    assert.equal(out.cases, 3);
    assert.equal(out.execution_gate, 'NOT_STARTED');
    assert.equal(out.can_claim_done, false);
    assert.ok(out.coverage.measured);
    assert.equal(out.coverage.passed, true);

    // Markdown brief contains 覆盖矩阵, 未纳入范围
    const mdPath = paths.withWorkspace(ws, () => dataRefs.resolve(out.test_report.markdown));
    const mdText = readFileSync(mdPath, 'utf8');
    assert.match(mdText, /## 覆盖矩阵/);
    assert.match(mdText, /F01 支付方式选择/);
    assert.match(mdText, /### 未纳入范围/);
    assert.match(mdText, /退款申请/);

    // 4. Simulate later page exploration collecting new DOM controls -> plan coverage surfaces new unattributed control and strict gate reflects COVERAGE_GAP
    paths.withWorkspace(ws, () => {
      observedTestIds.recordObservedControls(pid, 'http://127.0.0.1:9999/#/checkout', {
        e1: { role: 'button', name: '登录按钮' },
        e2: { role: 'button', name: '发票抬头编辑' },
      });
    });

    const covCmd = await runCli(['--session', 'cov-s1', 'plan', 'coverage', pid], env, tmp);
    assert.equal(covCmd.code, 0, covCmd.stderr);
    const covOut = JSON.parse(covCmd.stdout);
    assert.equal(covOut.has_structure, true);
    assert.deepEqual(covOut.coverage.unattributed_controls.map((c) => c.name), ['发票抬头编辑']);
    assert.ok(covOut.coverage_warnings.some((w) => w.includes('发票抬头编辑')));

    const shown = await runCli(['--session', 'cov-s1', 'plan', 'show'], env, tmp);
    assert.equal(shown.code, 0, shown.stderr);
    const shownJson = JSON.parse(shown.stdout);
    assert.equal(shownJson.execution_gate, 'NOT_STARTED');
    assert.ok(shownJson.coverage_warnings.some((w) => w.includes('发票抬头编辑')));
    assert.equal(shownJson.cases[0].feature_id, 'F01');
    assert.equal(shownJson.cases[0].scenario_id, 'F01-S1');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('plan.executionGate detects SMOKE_CASES, COVERAGE_GAP, and COMPLETE', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-gate-smoke-'));
  try {
    database.init(root);
    const proj = projects.create('GateSmoke', 'http://127.0.0.1:9998', '', 'gate-smoke', root);
    const pid = proj.id;
    const smokeCase = builder.ui_case('TC-UI-001', '空壳用例', {
      start_url: 'http://127.0.0.1:9998',
      actions: [],
      assertions: [],
    });
    const realCase = builder.ui_case('TC-UI-002', '完整用例', {
      start_url: 'http://127.0.0.1:9998',
      actions: [{ action: 'click', locators: [{ by: 'css', value: 'button' }] }],
      assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '.ok' }] }],
    });
    projects.saveCases(pid, [smokeCase, realCase], { root });

    const smokeGate = plan.executionGate(pid, [{ id: 'TC-001', status: '通过', replay: `${pid}/TC-UI-001` }], root);
    assert.equal(smokeGate.execution_gate, 'SMOKE_CASES');
    assert.equal(smokeGate.can_claim_done, false);
    assert.deepEqual(smokeGate.smoke_cases, ['TC-UI-001']);

    const covGapGate = plan.executionGate(
      pid,
      [{ id: 'TC-002', status: '通过', replay: `${pid}/TC-UI-002` }],
      root,
      { coverage: { passed: false, uncovered_scenarios: ['F1:失败(缺失)'], next_required_action: '补齐缺口' } },
    );
    assert.equal(covGapGate.execution_gate, 'COVERAGE_GAP');
    assert.equal(covGapGate.can_claim_done, false);

    const completeGate = plan.executionGate(
      pid,
      [{ id: 'TC-002', status: '通过', replay: `${pid}/TC-UI-002` }],
      root,
      { coverage: { passed: true } },
    );
    assert.equal(completeGate.execution_gate, 'COMPLETE');
    assert.equal(completeGate.can_claim_done, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('symmetric action/flow normal+invalid and multi-option toggle scenarios pass coverage gate while smoke-only plans remain blocked', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-cov-sym-'));
  try {
    const ws = join(tmp, 'ws');
    const skillDir = join(tmp, 'case-skill');
    mkdirSync(ws, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    const env = {
      AUTOSKILL_WORKSPACE: ws,
      AUTOSKILL_CASE_SKILL: skillDir,
      AUTOSKILL_DELIVERY_DIR: join(tmp, 'deliveries'),
      AUTOSKILL_WORKFLOW_BINDING: '',
    };
    const pid = 'agent-ui';
    await paths.withWorkspace(ws, () => projects.create('智能体对话', 'http://127.0.0.1:9997/', '', pid, ws));

    const completeDesignFile = join(tmp, 'full-design.json');
    writeFileSync(completeDesignFile, JSON.stringify({
      features: [
        {
          id: 'F01',
          module: '会话',
          name: '对话模式切换',
          kind: 'toggle',
          controls: ['智问模式', '任务模式'],
          options: ['智问模式', '任务模式'],
          scenarios: [
            { id: 'F01-S1', type: 'normal', name: '切换到任务模式' },
            { id: 'F01-S2', type: 'normal', name: '切回智问模式' },
          ],
        },
        {
          id: 'F02',
          module: '会话',
          name: '新会话',
          kind: 'action',
          controls: ['新会话按钮'],
          scenarios: [
            { id: 'F02-S1', type: 'normal', name: '新建会话成功' },
            { id: 'F02-S2', type: 'invalid', name: '重复点击新会话' },
          ],
        },
        {
          id: 'F03',
          module: '知识',
          name: '知识库选择',
          kind: 'flow',
          controls: ['知识库按钮'],
          scenarios: [
            { id: 'F03-S1', type: 'normal', name: '选择知识库并确定' },
            { id: 'F03-S2', type: 'invalid', name: '不选直接确定提示拦截' },
          ],
        },
      ],
      cases: [
        { id: 'C001', scenario: 'F01-S1', title: '切换到任务模式', steps: ['点击任务模式'], expected: ['进入任务模式'] },
        { id: 'C002', scenario: 'F01-S2', title: '切回智问模式', steps: ['点击智问模式'], expected: ['回到智问模式'] },
        { id: 'C003', scenario: 'F02-S1', title: '新建会话成功', steps: ['点击新会话'], expected: ['清空对话展示欢迎页'] },
        { id: 'C004', scenario: 'F02-S2', title: '重复点击新会话', steps: ['连续点击新会话'], expected: ['界面稳定不报错'] },
        { id: 'C005', scenario: 'F03-S1', title: '选择知识库并确定', steps: ['勾选知识库点确定'], expected: ['关联知识库成功'] },
        { id: 'C006', scenario: 'F03-S2', title: '不选直接确定', steps: ['不勾选点确定'], expected: ['按钮禁用或提示先选择'] },
      ],
      out_of_scope: [{ target: '智听', reason: '用户明确要求不测试智听' }],
    }), 'utf8');

    const ok = await runCli(['--session', 'sym-s1', 'plan', 'write', pid, '--file', completeDesignFile], env, tmp);
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    const out = JSON.parse(ok.stdout);
    assert.equal(out.coverage.passed, true);
    assert.equal(out.coverage.scenario_coverage, 1);

    // Smoke-only design (missing negative cases across features) still fails exit 2
    const smokeDesignFile = join(tmp, 'smoke-design.json');
    writeFileSync(smokeDesignFile, JSON.stringify({
      features: [
        { id: 'F01', name: '对话模式切换', kind: 'toggle', scenarios: [{ id: 'F01-S1', type: 'normal', name: '点击任务模式' }] },
        { id: 'F02', name: '新会话', kind: 'action', scenarios: [{ id: 'F02-S1', type: 'normal', name: '点击新会话' }] },
      ],
      cases: [
        { id: 'C001', scenario: 'F01-S1', title: '点击任务模式', steps: ['点击任务模式'], expected: ['切到任务模式'] },
        { id: 'C002', scenario: 'F02-S1', title: '点击新会话', steps: ['点击新会话'], expected: ['清空对话'] },
      ],
    }), 'utf8');
    const smokeBlocked = await runCli(['--session', 'sym-s2', 'plan', 'write', pid, '--file', smokeDesignFile], env, tmp);
    assert.equal(smokeBlocked.code, 2);
    assert.match(smokeBlocked.stderr + smokeBlocked.stdout, /设计覆盖不完整，已拒绝写入/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
