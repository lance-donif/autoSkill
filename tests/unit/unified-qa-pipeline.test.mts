import { analyzeHtmlAst } from '../../skills/autoskill/app/autoskill/inventory/html-ast-analyzer.mts';
import { normalizeScenarioType } from '../../skills/autoskill/app/autoskill/coverage.mts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  evaluateBranchQuota,
  validateDesign,
} from '../../skills/autoskill/app/autoskill/design/index.mts';
import {
  derivePageRiskProfile,
  summarizeBatchRiskProfiles,
} from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import { auditProjectQaDepth } from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { makeUiCase } from '../support/case-fixtures.mts';

void describe('Unified Risk Profile + Branch Quota + Red-Team QA Depth Audit Pipeline', () => {
  void it('1. derives risk levels, obligations, and human budgets for interactive vs static pages', () => {
    const formProfile = derivePageRiskProfile(
      {
        forms: [{ fields: [{ selector: '#email', type: 'email', required: true }, { selector: '#disabled', type: 'text', disabled: true }] }],
        risk_signals: {
          disabled_controls: [{ selector: '#disabled', label: '禁用输入框' }],
          readonly_controls: [{ selector: '#ro', label: '只读输入框' }],
          validation_rules: [{ selector: '#email', type: 'email', rule: 'email,required' }],
          native_dialogs: { has_confirm: true, has_prompt: true, triggers: [{ selector: '#confirm', label: '确认' }] },
          async_dom: { has_timers: true, has_dynamic_dom: true, hidden_controls: ['#revealed'] },
          composite_controls: ['#r1', '#r2'],
        },
        frames: [{ selector: '#frame1', name: 'frame1', has_forms: true, has_controls: true }],
      },
      { interactionProfile: 'form_workflow' },
    );

    assert.equal(formProfile.risk_level, 'high');
    assert.ok(formProfile.risk_tags.includes('has_disabled_controls'));
    assert.ok(formProfile.risk_tags.includes('has_validation_rules'));
    assert.ok(formProfile.risk_tags.includes('has_native_dialog'));
    assert.ok(formProfile.risk_tags.includes('has_iframe_form'));
    assert.ok(formProfile.risk_tags.includes('has_async_dom_mutation'));
    assert.ok(formProfile.recommended_case_budget.min_cases >= 3);
    assert.ok(formProfile.recommended_case_budget.min_negative_ratio >= 0.5);

    const staticProfile = derivePageRiskProfile(
      {
        risk_signals: {
          table_structure: { table_count: 2, table_selectors: ['table'], has_colspan_or_rowspan: true, has_hidden_text: true },
        },
      },
      { interactionProfile: 'static_or_blank' },
    );
    assert.equal(staticProfile.risk_level, 'low');
    assert.ok(staticProfile.risk_tags.includes('has_static_table_structure'));
    assert.equal(staticProfile.recommended_case_budget.min_cases, 1);
    assert.equal(staticProfile.recommended_case_budget.max_cases, 2);

    const summary = summarizeBatchRiskProfiles([
      { ...formProfile },
      { ...staticProfile },
    ]);
    assert.equal(summary.pages_with_risks, 2);
    assert.equal(summary.by_level.high, 1);
    assert.equal(summary.by_level.low, 1);
    assert.ok(summary.negative_or_boundary_obligations >= 4);
  });

  void it('2. rejects happy-path-only and atomic-explosion plans while passing balanced human-granularity plans', () => {
    const formRisk = derivePageRiskProfile(
      {
        risk_signals: {
          disabled_controls: [{ selector: '#dis', label: '禁用' }],
          validation_rules: [{ selector: '#email', type: 'email', rule: 'email' }],
        },
      },
      { interactionProfile: 'form_workflow' },
    );
    const dialogRisk = derivePageRiskProfile(
      {
        risk_signals: {
          native_dialogs: { has_confirm: true, has_prompt: true, triggers: [{ selector: '#c', label: 'confirm' }] },
        },
      },
      { interactionProfile: 'stateful_widget' },
    );
    const inventory = {
      pages: [
        {
          page_id: 'p-form',
          route_pattern: '/web/formPage.html',
          metadata: { interaction_profile: 'form_workflow', risk_profile: formRisk },
        },
        {
          page_id: 'p-alerts',
          route_pattern: '/web/alerts.html',
          metadata: { interaction_profile: 'stateful_widget', risk_profile: dialogRisk },
        },
      ],
      controls: [],
      features: [],
    };

    // Happy-path-only should fail strict branch quota
    const shallow = evaluateBranchQuota({
      inventory,
      strict: true,
      cases: [
        { case_id: 'TC-1', start_url: '/web/formPage.html', title: '正常填写表单提交' },
        { case_id: 'TC-2', start_url: '/web/alerts.html', title: '点击确认弹窗确定跳转' },
      ],
    });
    assert.equal(shallow.passed, false);
    const codes = new Set(shallow.issues.map((i) => i.code));
    assert.ok(codes.has('insufficient_page_case_quota'));
    assert.ok(codes.has('missing_invalid_input_negative'));
    assert.ok(codes.has('missing_disabled_state_check'));
    assert.ok(codes.has('missing_dialog_negative_branch'));

    // Atomic explosion emits a non-blocking warning instead of a hard freeze blocker
    const explodedCases = Array.from({ length: 15 }, (_, idx) => ({
      case_id: `TC-EXP-${idx}`,
      start_url: '/web/formPage.html',
      title: `单字段原子用例 ${idx} 非法禁用`,
    }));
    const exploded = evaluateBranchQuota({ inventory, strict: true, cases: explodedCases });
    const explosionIssue = exploded.issues.find((i) => i.code === 'atomic_case_explosion');
    assert.ok(explosionIssue, 'low-complexity page with 15 cases should still emit atomic_case_explosion warning');
    assert.equal(explosionIssue.severity, 'warning');
    assert.equal(
      exploded.issues.some((i) => i.code === 'atomic_case_explosion' && i.severity === 'error'),
      false,
    );

    // Rich single-route CRUD SPA (15 active controls, 17 cases) must not trigger atomic_case_explosion
    const richSpaInventory = {
      pages: [
        {
          page_id: 'p-agents',
          route_pattern: '/agents',
          metadata: {
            interaction_profile: 'form_workflow',
            risk_profile: { risk_tags: ['has_constrained_input'] },
          },
        },
      ],
      controls: Array.from({ length: 15 }, (_, idx) => ({
        control_id: `ctrl-${idx}`,
        page_id: 'p-agents',
        feature_id: `F-AGENT-${idx % 5}`,
        control_kind: idx % 3 === 0 ? 'input' : 'button',
        label: `控件${idx}`,
        in_global_nav: false,
      })),
    };
    const richSpaCases = Array.from({ length: 17 }, (_, idx) => ({
      case_id: `TC-AG-${idx}`,
      start_url: '/agents',
      feature_id: `F-AGENT-${idx % 5}`,
      title: idx % 2 === 0 ? `智能体CRUD主流程 ${idx}` : `智能体校验拦截负例 ${idx}`,
    }));
    const richQuota = evaluateBranchQuota({
      inventory: richSpaInventory,
      strict: true,
      cases: richSpaCases,
    });
    assert.equal(richQuota.issues.some((i) => i.code === 'atomic_case_explosion'), false);
    assert.equal(richQuota.passed, true);

    // Balanced human-granularity plan passes validateDesign
    const balanced = validateDesign([], {
      inventory,
      strictBranchQuota: true,
      cases: [
        { case_id: 'TC-F1', start_url: '/web/formPage.html', title: '表单正常填写与提交主流程' },
        { case_id: 'TC-F2', start_url: '/web/formPage.html', title: '表单非法邮箱格式校验拦截负例' },
        { case_id: 'TC-F3', start_url: '/web/formPage.html', title: '表单禁用控件与只读输入框不可编辑核验' },
        { case_id: 'TC-F4', start_url: '/web/formPage.html', title: '表单多选边界与清空状态核验' },
        { case_id: 'TC-A1', start_url: '/web/alerts.html', title: '确认弹窗确定分支与输入弹窗回显主流程' },
        { case_id: 'TC-A2', start_url: '/web/alerts.html', title: '确认弹窗取消分支拦截跳转负例' },
        { case_id: 'TC-A3', start_url: '/web/alerts.html', title: '输入弹窗取消返回空值分支负例' },
      ],
    });
    assert.ok(balanced.branch_quota);
    assert.equal(balanced.branch_quota.passed, true);
    assert.ok(balanced.branch_quota.summary.negative_ratio >= 0.45);
  });

  void it('3. audits Round-1 gaps (dialog dismiss / iframe / disabled) and hits 100/100 after Round-2 healing', () => {
    const inventory = {
      pages: [
        {
          page_id: 'p-alerts',
          route_pattern: '/web/alerts.html',
          metadata: {
            interaction_profile: 'stateful_widget',
            risk_profile: { risk_tags: ['has_native_dialog'] },
          },
        },
        {
          page_id: 'p-iframes',
          route_pattern: '/web/iframes.html',
          metadata: {
            interaction_profile: 'form_workflow',
            risk_profile: { risk_tags: ['has_iframe_form', 'has_disabled_controls'] },
          },
        },
        {
          page_id: 'p-tables',
          route_pattern: '/web/tables.html',
          metadata: {
            interaction_profile: 'static_or_blank',
            risk_profile: { risk_tags: ['has_static_table_structure'] },
          },
        },
      ],
    };

    const round1Cases = [
      makeUiCase({
        id: 'TC-UI-001',
        url: 'http://127.0.0.1:8799/web/alerts.html',
        title: '确认弹窗点击确定后正常跳转结果页',
        actions: [
          { action: 'dialog', response: 'accept' },
          { action: 'click', target: '确认弹窗链接' },
        ],
        assertions: [{ assertion: 'url_contains', expected: 'simpleTest.html' }],
      }),
      makeUiCase({
        id: 'TC-UI-002',
        url: 'http://127.0.0.1:8799/web/iframes.html',
        title: '页面标题展示检查',
        actions: [{ action: 'click', target: '提交按钮' }],
        assertions: [{ assertion: 'visible', target: '标题' }],
      }),
      makeUiCase({
        id: 'TC-UI-003',
        url: 'http://127.0.0.1:8799/web/tables.html',
        title: '静态表格基础单元格内容展示核验',
        actions: [],
        assertions: [{ assertion: 'contains', target: '表格首列', expected: '列一数据' }, { assertion: 'contains', target: '表格次列', expected: '列二数据' }, { assertion: 'visible', target: '主表格' }],
      }),
    ];

    const r1 = auditProjectQaDepth({ inventory, cases: round1Cases });
    assert.equal(r1.passed, false);
    assert.ok(r1.overall_score < 80);
    const gapTypes = new Set(r1.high_value_missing_gaps.map((g) => g.gap_type));
    assert.ok(gapTypes.has('missing_dialog_cancel_branch'));
    assert.ok(gapTypes.has('missing_iframe_isolation_branch'));
    assert.ok(gapTypes.has('missing_hidden_or_boundary_assertion'));

    const round2Cases = [
      ...round1Cases.filter((c) => c.id !== 'TC-UI-002'),
      makeUiCase({
        id: 'TC-UI-002',
        url: 'http://127.0.0.1:8799/web/iframes.html',
        title: '表单提交后展示提交结果',
        actions: [{ action: 'click', target: '提交按钮' }],
        assertions: [{ assertion: 'contains', target: '结果区', expected: '提交成功' }],
      }),
      makeUiCase({
        id: 'TC-UI-004',
        url: 'http://127.0.0.1:8799/web/alerts.html',
        title: '确认弹窗点击取消拦截跳转并验证未跳转停留原页（负例）',
        actions: [
          { action: 'dialog', response: 'dismiss' },
          { action: 'click', target: '确认弹窗链接' },
        ],
        assertions: [
          { assertion: 'visible', target: '确认弹窗链接' },
          { assertion: 'not_contains', target: '正文', expected: 'Heading' },
        ],
      }),
      makeUiCase({
        id: 'TC-UI-005',
        url: 'http://127.0.0.1:8799/web/alerts.html',
        title: '带默认值输入弹窗点击取消返回空值边界核验',
        actions: [
          { action: 'dialog', response: 'dismiss' },
          { action: 'click', target: '输入弹窗链接' },
        ],
        assertions: [
          { assertion: 'contains', target: '结果区', expected: 'null' },
          { assertion: 'not_contains', target: '结果区', expected: 'This is a default value' },
        ],
      }),
      makeUiCase({
        id: 'TC-UI-006',
        url: 'http://127.0.0.1:8799/web/iframes.html',
        title: '跨内嵌框架填写非法邮箱拦截提交负例验证',
        actions: [
          { action: 'frame_enter', selector: '#iframe1' },
          { action: 'fill', target: '邮箱输入框', value: 'bad-email' },
          { action: 'click', target: '提交按钮' },
        ],
        assertions: [
          { assertion: 'visible', target: '邮箱输入框' },
          { assertion: 'not_contains', target: '页面', expected: 'We Arrive Here' },
        ],
      }),
      makeUiCase({
        id: 'TC-UI-007',
        url: 'http://127.0.0.1:8799/web/iframes.html',
        title: '跨内嵌框架核验禁用输入框与禁用分组不可编辑边界',
        actions: [
          { action: 'frame_enter', selector: '#iframe1' },
          { action: 'fill', target: '正常输入框', value: '有效文本' },
          { action: 'click', target: '复选框' },
        ],
        assertions: [
          { assertion: 'disabled', target: '禁用输入框' },
          { assertion: 'value', target: '正常输入框', expected: '有效文本' },
          { assertion: 'checked', target: '复选框', expected: true },
        ],
      }),
      makeUiCase({
        id: 'TC-UI-008',
        url: 'http://127.0.0.1:8799/web/tables.html',
        title: '静态表格隐藏节点不可见与跨列合并表头边界核验',
        actions: [],
        assertions: [
          { assertion: 'hidden', target: '隐藏文本' },
          { assertion: 'attribute', target: '合并表头', name: 'colspan', expected: '2' },
          { assertion: 'not_contains', target: '主表格', expected: '隐藏敏感字' },
        ],
      }),
    ];

    const r2 = auditProjectQaDepth({ inventory, cases: round2Cases });
    assert.equal(r2.overall_score, 100);
    assert.equal(r2.passed, true);
    assert.equal(r2.high_value_missing_gaps.length, 0);
    assert.equal(r2.summary.dual_gate_warnings, 0);
  });

  void it('4. fixes blind-test frictions: positive/happy_path aliases, readable targets without #id, and no over-padding on 1-link or plain static pages', () => {
    assert.equal(normalizeScenarioType('positive'), '正常');
    assert.equal(normalizeScenarioType('happy_path'), '正常');
    assert.equal(normalizeScenarioType('main_flow'), '正常');
    assert.equal(normalizeScenarioType('负例'), '无效');

    const profile = derivePageRiskProfile(
      {
        risk_signals: {
          disabled_controls: [{ selector: '#disabled', label: 'Disabled 按钮' }],
        },
      },
      { interactionProfile: 'stateful_widget' },
    );
    const disabledOb = profile.required_obligations.find((o) => o.tag === 'has_disabled_controls');
    assert.ok(disabledOb);
    assert.ok(disabledOb?.targets);
    assert.ok(disabledOb.targets.every((t) => !t.startsWith('#')));

    const oneLinkProfile = derivePageRiskProfile(
      {},
      {
        interactionProfile: 'stateful_widget',
        visibleControls: [{ control_kind: 'link' }],
      },
    );
    assert.equal(oneLinkProfile.risk_level, 'low');
    assert.equal(oneLinkProfile.recommended_case_budget.min_cases, 1);
    assert.equal(oneLinkProfile.recommended_case_budget.min_negative_cases, 0);

    const lightAudit = auditProjectQaDepth({
      inventory: {
        pages: [
          {
            page_id: 'p-link',
            route_pattern: '/web/ClickTest.html',
            controls: [{ control_kind: 'link', label: 'Click' }],
            metadata: { interaction_profile: 'stateful_widget', risk_profile: oneLinkProfile },
          },
          {
            page_id: 'p-text',
            route_pattern: '/web/002-text-and-inline.html',
            metadata: { interaction_profile: 'static_or_blank', risk_profile: { risk_tags: [] } },
          },
        ],
      },
      cases: [
        makeUiCase({
          id: 'TC-UI-001',
          url: 'http://127.0.0.1:8799/web/ClickTest.html',
          title: '点击加粗包裹的超链接跳转至指定目标页并核验页面身份',
          actions: [{ action: 'click', target: 'Click 链接' }],
          assertions: [
            { assertion: 'url_contains', expected: 'xhtmlTest.html' },
            { assertion: 'contains', target: '目标页主标题', expected: 'XHTML Might Be The Future' },
          ],
        }),
        makeUiCase({
          id: 'TC-UI-002',
          url: 'http://127.0.0.1:8799/web/002-text-and-inline.html',
          title: '核验静态行内语义文本与引用段落完整渲染',
          actions: [],
          assertions: [{ assertion: 'contains', target: '引用块', expected: 'A quotation.' }],
        }),
      ],
    });
    assert.equal(lightAudit.overall_score, 100);
    assert.equal(lightAudit.passed, true);
    assert.equal(lightAudit.high_value_missing_gaps.length, 0);

    // Click-navigation case with URL assertion alone still passes (advisory only, non-blocking)
    const advisoryLinkAudit = auditProjectQaDepth({
      inventory: {
        pages: [
          {
            page_id: 'p-link',
            route_pattern: '/web/ClickTest.html',
            controls: [{ control_kind: 'link', label: 'Click' }],
            metadata: { interaction_profile: 'stateful_widget', risk_profile: oneLinkProfile },
          },
        ],
      },
      cases: [
        makeUiCase({
          id: 'TC-UI-001',
          url: 'http://127.0.0.1:8799/web/ClickTest.html',
          title: '点击加粗包裹的超链接仅核验地址',
          actions: [{ action: 'click', target: 'Click 链接' }],
          assertions: [{ assertion: 'url_contains', expected: 'xhtmlTest.html' }],
        }),
      ],
    });
    assert.equal(advisoryLinkAudit.passed, true);
    assert.equal(advisoryLinkAudit.high_value_missing_gaps.length, 0);
    assert.equal(advisoryLinkAudit.pages[0]?.advisories?.[0]?.code, 'recommend_landing_page_identity');
  });

  void it('5. cheerio static DOM AST guard blocks bogus static form false positives and non-JS dialog/iframe noise', () => {
    const bogusFormHtml = '<html><body><form id="form"><input id="email" type="email" required><input id="name" type="text"></form></body></html>';
    const bogusAst = analyzeHtmlAst(bogusFormHtml, 'http://127.0.0.1:8799/web/accessibility/004-form-controls.html');
    assert.equal(bogusAst.engine, 'cheerio');
    assert.equal(bogusAst.is_static_form_fixture, true);
    assert.equal(bogusAst.bogus_static_forms_count, 1);
    assert.equal(bogusAst.real_submittable_forms_count, 0);

    const bogusRisk = derivePageRiskProfile(
      {
        forms: [{ fields: [{ selector: '#email', type: 'email', required: true }] }],
        risk_signals: { validation_rules: [{ selector: '#email', type: 'email', rule: 'email,required' }] },
        html_ast: bogusAst,
      },
      { interactionProfile: 'static_or_blank' },
    );
    assert.equal(bogusRisk.risk_tags.includes('has_validation_rules'), false);
    assert.equal(bogusRisk.risk_tags.includes('static_form_fixture'), true);
    assert.equal(bogusRisk.recommended_case_budget.min_cases, 1);

    const htmlDialogAst = analyzeHtmlAst(
      '<html><body><details open><summary>Settings</summary><p>Body</p></details><dialog open><button>OK</button></dialog></body></html>',
      'http://127.0.0.1:8799/web/accessibility/011-details-and-dialog.html',
    );
    assert.equal(htmlDialogAst.has_window_dialog_api, false);
    assert.equal(htmlDialogAst.has_native_details, true);

    const staticIframeAst = analyzeHtmlAst(
      '<html><body><iframe id="f1" src="about:blank"></iframe></body></html>',
      'http://127.0.0.1:8799/web/accessibility/014-iframe.html',
    );
    assert.equal(staticIframeAst.archetype, 'static_iframe_shell');

    const quota = evaluateBranchQuota({
      strict: true,
      inventory: {
        pages: [
          {
            page_id: 'p-form',
            route_pattern: '/web/accessibility/004-form-controls.html',
            metadata: { interaction_profile: 'static_or_blank', html_ast: bogusAst, risk_profile: bogusRisk },
          },
          {
            page_id: 'p-dlg',
            route_pattern: '/web/accessibility/011-details-and-dialog.html',
            metadata: { interaction_profile: 'static_or_blank', html_ast: htmlDialogAst },
          },
          {
            page_id: 'p-ifr',
            route_pattern: '/web/accessibility/014-iframe.html',
            metadata: { interaction_profile: 'static_or_blank', html_ast: staticIframeAst },
          },
        ],
      },
      cases: [
        makeUiCase({ id: 'TC-1', url: 'http://127.0.0.1:8799/web/accessibility/004-form-controls.html', title: '核验静态表单控件初始结构', assertions: [{ assertion: 'visible' }] }),
        makeUiCase({ id: 'TC-2', url: 'http://127.0.0.1:8799/web/accessibility/011-details-and-dialog.html', title: '核验静态详情折叠与对话容器', assertions: [{ assertion: 'visible' }] }),
        makeUiCase({ id: 'TC-3', url: 'http://127.0.0.1:8799/web/accessibility/014-iframe.html', title: '核验静态空白内嵌框架壳', assertions: [{ assertion: 'visible' }] }),
      ],
    });
    assert.equal(quota.passed, true, JSON.stringify(quota.issues));

    const realAjaxAst = analyzeHtmlAst(
      '<html><body><form action="javascript:updateDom()"><input name="typer"><input type="submit"></form><script>setTimeout(function(){}, 100);</script></body></html>',
      'http://127.0.0.1:8799/web/ajaxy_page.html',
    );
    assert.equal(realAjaxAst.archetype, 'real_async_form');
    assert.equal(realAjaxAst.real_submittable_forms_count, 1);
  });
});
