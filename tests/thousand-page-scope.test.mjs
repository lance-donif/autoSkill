import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as caseSubmission from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as contextService from '../skills/autoskill/app/autoskill/context-service.mjs';
import * as coverage from '../skills/autoskill/app/autoskill/coverage.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as observedTestIds from '../skills/autoskill/app/autoskill/observed-testids.mjs';
import * as pageScope from '../skills/autoskill/app/autoskill/page-scope.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as taskContext from '../skills/autoskill/app/autoskill/task-context.mjs';

const GLOBAL_SIDEBAR_ITEMS = Array.from({ length: 25 }, (_, idx) => ({
  role: 'menuitem',
  name: `全局菜单模块-${String(idx + 1).padStart(2, '0')}`,
}));

function buildPageRefs(businessControls) {
  const refs = {};
  let seq = 1;
  for (const nav of GLOBAL_SIDEBAR_ITEMS) {
    refs[`e${seq}`] = { role: nav.role, name: nav.name };
    seq += 1;
  }
  for (const ctrl of businessControls) {
    refs[`e${seq}`] = ctrl;
    seq += 1;
  }
  return refs;
}

function seedHistoricalPages(projectId, root) {
  for (let p = 1; p <= 50; p += 1) {
    const tag = String(p).padStart(2, '0');
    const url = `https://app.test/modules/page-${tag}`;
    const sess = `hist-page-${tag}`;
    const pageControls = Array.from({ length: 13 }, (_, cIdx) => ({
      role: cIdx % 2 === 0 ? 'button' : 'textbox',
      name: `历史页${tag}-业务控件-${cIdx + 1}`,
    }));
    taskContext.withSession(sess, () => {
      observedTestIds.recordObservedControls(projectId, url, buildPageRefs(pageControls), { root });
      observedTestIds.recordObservedTestIds(
        projectId,
        url,
        [`p${tag}-save-btn`, `p${tag}-filter-input`],
        { root },
      );
    });
  }
}

function buildPage51Design() {
  return {
    features: [
      {
        id: 'F01',
        module: '智能体编排',
        name: '智能体基础信息输入',
        kind: 'input',
        controls: ['智能体名称', '最大对话轮次'],
        rules: '1-50字符，轮次1-20',
        scenarios: [
          { id: 'F01-S1', type: '正常', name: '输入合法名称与轮次' },
          { id: 'F01-S2', type: '无效', name: '名称为空提示必填' },
          { id: 'F01-S3', type: '边界', name: '轮次边界20校验' },
        ],
      },
      {
        id: 'F02',
        module: '智能体编排',
        name: '基座模型选择',
        kind: 'enum',
        controls: ['基座模型'],
        options: ['轻量模型', '推理模型'],
        scenarios: [
          { id: 'F02-S1', type: '选项', option: '轻量模型', name: '切换轻量模型' },
          { id: 'F02-S2', type: '选项', option: '推理模型', name: '切换推理模型' },
        ],
      },
      {
        id: 'F03',
        module: '智能体编排',
        name: '流式响应开关',
        kind: 'toggle',
        controls: ['启用流式响应'],
        scenarios: [
          { id: 'F03-S1', type: '开启', name: '开启流式响应' },
          { id: 'F03-S2', type: '关闭', name: '关闭流式响应' },
        ],
      },
      {
        id: 'F04',
        module: '智能体编排',
        name: '草稿保存与发布',
        kind: 'action',
        controls: ['保存草稿', '发布智能体'],
        scenarios: [
          { id: 'F04-S1', type: '成功', name: '保存草稿并发布成功' },
          { id: 'F04-S2', type: '失败', name: '未配置提示词时发布拦截' },
        ],
      },
    ],
    cases: [
      { id: 'TC-51-01', scenario: 'F01-S1', title: '填写合法智能体名称与最大对话轮次', steps: ['填写 智能体名称 和 最大对话轮次'], expected: ['校验通过'] },
      { id: 'TC-51-02', scenario: 'F01-S2', title: '智能体名称为空校验拦截', steps: ['清空 智能体名称 点击 保存草稿'], expected: ['提示必填'] },
      { id: 'TC-51-03', scenario: 'F01-S3', title: '最大对话轮次边界值20校验', steps: ['填写 最大对话轮次 20'], expected: ['允许保存'] },
      { id: 'TC-51-04', scenario: 'F02-S1', title: '选择基座模型为轻量模型', steps: ['选择 基座模型 轻量模型'], expected: ['切换成功'] },
      { id: 'TC-51-05', scenario: 'F02-S2', title: '选择基座模型为推理模型', steps: ['选择 基座模型 推理模型'], expected: ['切换成功'] },
      { id: 'TC-51-06', scenario: 'F03-S1', title: '开启启用流式响应开关', steps: ['开启 启用流式响应'], expected: ['状态为开启'] },
      { id: 'TC-51-07', scenario: 'F03-S2', title: '关闭启用流式响应开关', steps: ['关闭 启用流式响应'], expected: ['状态为关闭'] },
      { id: 'TC-51-08', scenario: 'F04-S1', title: '保存草稿并发布智能体成功', steps: ['点击 保存草稿 后点击 发布智能体'], expected: ['状态变为已发布'] },
      { id: 'TC-51-09', scenario: 'F04-S2', title: '缺少配置时发布智能体失败拦截', steps: ['直接点击 发布智能体'], expected: ['提示补齐配置'] },
    ],
  };
}

function build300ProjectCases() {
  const all = [];
  const uiLogin = builder.ui_case('TC-LOGIN-UI', '企业统一门户登录', {
    start_url: 'https://app.test/login',
    actions: [{ action: 'click', locators: [{ by: 'css', value: '#login-btn' }] }],
    assertions: [{ assertion: 'url_contains', expected: '/home' }],
  });
  uiLogin.module = '公共认证';
  uiLogin.requirement_ids = ['REQ-AUTH'];
  all.push(uiLogin);

  const apiLogin = builder.api_case('TC-LOGIN-API', '令牌登录接口', 'POST', '/api/auth/token', { status: 200 });
  apiLogin.module = '公共认证';
  apiLogin.requirement_ids = ['REQ-AUTH'];
  all.push(apiLogin);

  // 49 unrelated modules * 6 cases = 294 unrelated cases
  for (let m = 1; m <= 49; m += 1) {
    const mTag = String(m).padStart(2, '0');
    for (let c = 1; c <= 6; c += 1) {
      const id = `TC-MOD${mTag}-0${c}`;
      const item = builder.ui_case(id, `模块${mTag}新建与配置流程-${c}`, {
        start_url: `https://app.test/modules/page-${mTag}`,
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#act' }] }],
        assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '.ok' }] }],
      });
      item.module = `历史模块-${mTag}`;
      item.requirement_ids = [`REQ-M${mTag}`];
      all.push(item);
    }
  }

  // 4 target-page regression cases for /studio/agents ("智能体编排")
  const targetSpecs = [
    ['TC-AGENT-01', '智能体编排列表搜索', 'https://app.test/studio/agents', '智能体编排'],
    ['TC-AGENT-02', '进入智能体参数配置子页', 'https://app.test/studio/agents/config', '智能体编排'],
    ['TC-AGENT-03', '智能体发布流转校验', 'https://app.test/studio/publish?appId=ag_01', '智能体发布'],
    ['TC-AGENT-04', '智能体编排版本回滚', 'https://app.test/', '智能体编排'],
  ];
  for (const [id, title, startUrl, mod] of targetSpecs) {
    const item = builder.ui_case(id, title, {
      start_url: startUrl,
      actions: [{ action: 'click', locators: [{ by: 'css', value: '#agent-btn' }] }],
      assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '.agent-ok' }] }],
    });
    item.module = mod;
    item.requirement_ids = ['REQ-AGENT'];
    all.push(item);
  }
  return all;
}

test('pageScope infers single-page target scope and fences vertical sub-routes vs horizontal modules', () => {
  const scope = pageScope.inferTargetScope({
    prompt: '本次迭代修改【智能体编排】页面的发布与配置功能',
    targetUrl: 'https://app.test/studio/agents/?tab=draft',
  });
  assert.equal(scope.mode, 'single_page_deep_dive');
  assert.equal(scope.target_route, '/studio/agents');
  assert.equal(scope.module_hint, '智能体编排');
  assert.match(scope.scope_fence_rule, /复用项目共享登录态/);
  assert.match(scope.scope_fence_rule, /严禁横向点击全局导航栏漫游其他无关功能页面/);

  const hashScope = pageScope.inferTargetScope({
    prompt: '新增 /workflow/triggers 触发器配置页面',
    targetUrl: 'https://app.test/',
  });
  assert.equal(hashScope.target_route, '/workflow/triggers');

  // Vertical sub-routes must be allowed
  assert.equal(pageScope.isVerticalSubRoute('/agents', '/agents/config'), true);
  assert.equal(pageScope.isVerticalSubRoute('https://app.test/studio/agents', 'https://app.test/studio/agents/108/publish'), true);
  assert.equal(pageScope.isVerticalSubRoute('https://app.test/#/studio/agents', 'https://app.test/#/studio/agents/detail?tab=1'), true);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/studio/runner?appId=ag_1001'), true);
  assert.equal(pageScope.isVerticalSubRoute('/agents', '/inspector?id=88'), true);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/studio/agent-preview/88'), true);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/studio/wizard/step-2'), true);

  // Horizontal unrelated modules must be blocked
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/billing'), false);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/system/users'), false);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/audit-logs'), false);
  assert.equal(pageScope.isVerticalSubRoute('/studio/agents', '/studio/datasets'), false);
  assert.equal(pageScope.isVerticalSubRoute('/modules/page-5', '/modules/page-50'), false);
  assert.equal(pageScope.isVerticalSubRoute('https://app.test/agents', 'https://other.test/agents/config'), false);
});

test('50-page project with 650+ historical controls and 25 global menu items isolates page 51 and passes 80% coverage gate', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-thousand-pages-'));
  try {
    const root = join(tmp, 'ws');
    const skillDir = join(tmp, 'case-skill');
    mkdirSync(root, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    database.init(root);

    const pid = 'ent-thousand';
    projects.createProject('千页企业门户', 'https://app.test', 'enterprise', pid, root);

    // Seed 50 historical pages: 50 * 13 = 650 historical controls + 25 repeated global sidebar items + 100 testids
    seedHistoricalPages(pid, root);

    // Without session scoping, fallback loads all 50 routes (650 business controls; 25 global menu items stripped)
    const unscoped = observedTestIds.loadObservedControls(pid, { root, session: 'unrecorded-session' });
    assert.equal(unscoped.global_chrome_controls.length, 25);
    assert.equal(unscoped.all_controls.length, 650);
    assert.equal(unscoped.all_testids.length, 100);

    // Explicit in_global_nav / global container items are skipped immediately even on recording
    const page51BusinessControls = [
      { role: 'textbox', name: '智能体名称' },
      { role: 'spinbutton', name: '最大对话轮次' },
      { role: 'combobox', name: '基座模型' },
      { role: 'switch', name: '启用流式响应' },
      { role: 'button', name: '保存草稿' },
      { role: 'button', name: '发布智能体' },
    ];
    const page51Refs = {
      ...buildPageRefs(page51BusinessControls),
      e900: { role: 'menuitem', name: '显式全局导航链接', in_global_nav: true },
      e901: { role: 'button', name: '顶栏租户切换器', container: 'aside.ant-layout-sider' },
    };

    // Visit page 51 inside isolated session 'iter-page-51'
    await taskContext.withSession('iter-page-51', async () => {
      observedTestIds.recordObservedControls(pid, 'https://app.test/studio/agents', page51Refs, { root });
      observedTestIds.recordObservedTestIds(
        pid,
        'https://app.test/studio/agents',
        ['agent-save-draft', 'agent-publish-btn'],
        { root },
      );

      const scoped = observedTestIds.loadObservedControls(pid, { root });
      assert.equal(scoped.global_chrome_controls.length, 25);
      assert.equal(scoped.all_controls.length, 6);
      assert.deepEqual(
        scoped.all_controls.map((c) => c.name).sort(),
        page51BusinessControls.map((c) => c.name).sort(),
      );
      // Union of all project testids (100 historical + 2 page-51 = 102) remains intact
      assert.equal(scoped.all_testids.length, 102);
      assert.ok(scoped.all_testids.includes('p01-save-btn'));
      assert.ok(scoped.all_testids.includes('agent-publish-btn'));

      // Historical testids from shared/older pages are never falsely rejected as hallucinated
      const stubRunner = { queue: () => ({ id: 'r1' }), run: () => ({ id: 'r1' }), create: () => ({ id: 'r1' }), publicRun: (r) => r };
      const stubJobs = { enqueue: () => ({ id: 'j1', run_id: 'r1' }) };
      const submitted = await caseSubmission.submit(pid, {
        title: '跨页引用已观测历史testid校验',
        start_url: 'https://app.test/studio/agents',
        no_login: true,
        actions: [{ action: 'click', target: 'testid=p01-save-btn' }],
        assertions: [{ assertion: 'visible', target: 'testid=agent-publish-btn' }],
      }, { runner: stubRunner, jobs: stubJobs, root });
      assert.ok(submitted.candidate_id);

      // 80% coverage gate passes on the first try for page 51 design!
      const designPayload = buildPage51Design();
      const normalized = coverage.normalizeDesign(designPayload, { strictStructure: true });
      const evalReport = coverage.evaluate(normalized, { observed: scoped, threshold: 0.8 });
      assert.equal(evalReport.passed, true);
      assert.equal(evalReport.control_attribution, 1);

      const written = paths.withWorkspace(root, () => plan.useFolder(skillDir, () => plan.write(pid, designPayload, {
        delivery: false,
        strictStructure: true,
        requirement: '迭代第51页智能体编排',
        root,
      })));
      assert.equal(written.cases, 9);
      assert.equal(written.coverage.passed, true);
      assert.equal(written.coverage.control_attribution, 1);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('300-case project filters shared login cases and target-page regression cases via selectScopedExistingCases and contextService', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-300-cases-'));
  try {
    mkdirSync(paths.localPath(root), { recursive: true });
    await paths.withWorkspace(root, () => {
      database.init(root);
      const pid = 'ent-suite';
      projects.createProject('千页回归库', 'https://app.test', 'enterprise', pid, root);

      const all300 = build300ProjectCases();
      assert.equal(all300.length, 300);

      const reqRecords = [
        { id: 'REQ-AUTH', module: '公共认证', title: '统一认证', source: 'prd.md' },
        { id: 'REQ-AGENT', module: '智能体编排', title: '智能体编排', source: 'prd.md' },
        ...Array.from({ length: 49 }, (_, i) => {
          const mTag = String(i + 1).padStart(2, '0');
          return { id: `REQ-M${mTag}`, module: `历史模块-${mTag}`, title: `模块${mTag}`, source: 'prd.md' };
        }),
      ];
      projects.saveCases(pid, all300, { requirementRecords: reqRecords, root });
      projects.setAuth(pid, { ui_case: 'TC-LOGIN-UI', api_case: 'TC-LOGIN-API' }, root);

      const stored = projects.cases(pid, { root });
      const auth = projects.auth(pid, root);
      const scoped = pageScope.selectScopedExistingCases(stored, {
        prompt: '修改【智能体编排】页面的配置与发布流转',
        targetUrl: 'https://app.test/studio/agents',
        auth,
      });

      assert.equal(scoped.total_project_cases, 300);
      assert.deepEqual(scoped.login_cases.map((c) => c.id).sort(), ['TC-LOGIN-API', 'TC-LOGIN-UI']);
      assert.deepEqual(
        scoped.matched_page_cases.map((c) => c.id).sort(),
        ['TC-AGENT-01', 'TC-AGENT-02', 'TC-AGENT-03', 'TC-AGENT-04'],
      );
      assert.equal(scoped.omitted_unrelated_cases, 294);

      // contextService.context with targetUrl + prompt scopes returned cases & exposes target_scope
      const directCtx = contextService.context(pid, {
        prompt: '修改【智能体编排】页面的配置与发布流转',
        targetUrl: 'https://app.test/studio/agents',
      });
      assert.equal(directCtx.target_scope.mode, 'single_page_deep_dive');
      assert.equal(directCtx.target_scope.target_route, '/studio/agents');
      assert.equal(directCtx.target_scope.shared_login_cases.length, 2);
      assert.equal(directCtx.target_scope.matched_page_cases_count, 4);
      assert.equal(directCtx.target_scope.total_project_cases, 300);
      assert.equal(directCtx.cases.length, 6);

      // contextService.resolveContext(url) automatically passes the target URL into target_scope
      const resolvedCtx = contextService.resolveContext('https://app.test/studio/agents', {
        prompt: '修改智能体编排页面',
      });
      assert.equal(resolvedCtx.matched, true);
      assert.equal(resolvedCtx.matched_by, 'url');
      assert.equal(resolvedCtx.target_scope.target_route, '/studio/agents');
      assert.equal(resolvedCtx.target_scope.matched_page_cases_count, 4);
      assert.equal(resolvedCtx.cases.length, 6);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
