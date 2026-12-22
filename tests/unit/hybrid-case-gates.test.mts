import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bundledSkills } from '../../plugin/index.mts';
import {
  findReadabilityIssues,
  MISSING_STEPS,
} from '../../skills/autoskill/app/autoskill/case-document.mts';
import {
  EffectiveTestGateError,
  evaluateEffectiveUiCase,
} from '../../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import { REPO_ROOT } from '../support/tear-runner.mts';

const FORM_PAGE_PROFILE = {
  route_pattern: '/profile/edit',
  interaction_profile: 'form_workflow',
  baseline_headings: ['个人资料编辑'],
  baseline_button_labels: ['保存资料', '重置'],
  forms: [{ submit_selector: 'button[type="submit"]' }],
  controls: [
    { role: 'textbox', label: '联系邮箱', name: 'email', selector: '#contact-email', control_kind: 'input' },
    { role: 'button', label: '保存资料', selector: 'button[type="submit"]', control_kind: 'action' },
  ],
};

const STATEFUL_WIDGET_PROFILE = {
  route_pattern: '/tools/filter-panel',
  interaction_profile: 'stateful_widget',
  baseline_headings: ['筛选工具面板'],
  baseline_button_labels: ['应用筛选'],
  forms: [],
  controls: [
    { role: 'textbox', label: '关键词', name: 'keyword', selector: '#keyword-box', control_kind: 'input' },
    { role: 'button', label: '应用筛选', selector: '#apply-filter', control_kind: 'action' },
  ],
};

const STATIC_DISPLAY_PROFILE = {
  route_pattern: '/docs/release-notes',
  interaction_profile: 'static_display',
  baseline_headings: ['版本发布说明'],
  baseline_button_labels: [],
  forms: [],
  controls: [],
};

const BOILERPLATE_MULTILINE_EXPECTED = [
  '1. 页面正常加载且初始状态渲染完整',
  '2. 核心交互操作生效且无未预期异常',
  '3. 后态断言与页面实际表现一致',
].join('\n');

const BOILERPLATE_MULTILINE_STEPS = [
  '1. 打开目标页面并检查初始状态渲染完整',
  '2. 执行页面核心交互操作',
  '3. 核验页面后态断言与实际表现一致',
];

function buildUiCase({
  id = 'TC-UI-HYBRID-001',
  title = '更新个人联系邮箱并保存',
  preconditions = '已登录系统并进入个人资料编辑页',
  steps,
  expected,
  startUrl = 'http://127.0.0.1:8787/profile/edit',
  actions = [],
  assertions = [],
}: {
  id?: string;
  title?: string;
  preconditions?: string;
  steps: string[];
  expected: string;
  startUrl?: string;
  actions?: Array<Record<string, unknown>>;
  assertions?: Array<Record<string, unknown>>;
}) {
  return {
    id,
    kind: 'ui',
    title,
    preconditions,
    steps,
    expected,
    extensions: {
      test_case_document: {
        description: title,
        preconditions,
        steps,
        expected,
      },
      automation: {
        start_url: startUrl,
        actions,
        assertions,
      },
    },
  };
}

void describe('Hybrid dual-layer case gates & adversarial regression suite', () => {
  void describe('1. 子 Skill 升级与按需规范存在性', () => {
    void it('registers autoskill and user-invocable test-cases in bundledSkills()', async () => {
      const skills = await bundledSkills();
      const names = skills.map((skill) => skill.name);
      assert.ok(names.includes('autoskill'), 'bundledSkills() 必须包含 autoskill');
      assert.ok(names.includes('test-cases'), 'bundledSkills() 必须包含 test-cases');

      const testCasesSkill = skills.find((skill) => skill.name === 'test-cases');
      assert.equal(
        testCasesSkill?.invocation?.userInvocable,
        true,
        'test-cases 子 Skill 的 invocation.userInvocable 必须为 true',
      );
    });

    void it('ships non-empty writing-rules.md and references it from test-cases/SKILL.md', () => {
      const rulesPath = join(REPO_ROOT, 'skills/autoskill/references/test-cases/references/writing-rules.md');
      assert.equal(existsSync(rulesPath), true, 'writing-rules.md 必须存在');
      const rulesText = readFileSync(rulesPath, 'utf8').trim();
      assert.ok(rulesText.length > 0, 'writing-rules.md 不能为空');

      const skillDocPath = join(REPO_ROOT, 'skills/autoskill/references/test-cases/SKILL.md');
      const skillDoc = readFileSync(skillDocPath, 'utf8');
      assert.ok(skillDoc.includes('writing-rules.md'), 'references/test-cases/SKILL.md 必须引用 writing-rules.md');
    });
  });

  void describe('2. 多行编号套话拦截（真实坏样本）', () => {
    void it('blocks multiline numbered boilerplate expected text and 3-step generic templates in findReadabilityIssues', () => {
      const expectedIssues = findReadabilityIssues({
        title: '保存个人联系邮箱',
        preconditions: '已进入个人资料编辑页',
        steps: [
          '1. 在个人资料编辑页查看当前联系邮箱',
          '2. 在联系邮箱输入框填写 mock-edge+test@demo.example.test',
          '3. 点击【保存资料】并核验保存提示',
        ],
        expected: BOILERPLATE_MULTILINE_EXPECTED,
      });
      assert.ok(expectedIssues.length > 0, '3 行编号套话预期必须被 findReadabilityIssues 拦截');

      const stepTemplateIssues = findReadabilityIssues({
        title: '保存个人联系邮箱',
        preconditions: '已进入个人资料编辑页',
        steps: BOILERPLATE_MULTILINE_STEPS,
        expected: '页面弹出“保存成功”提示并回显新联系邮箱',
      });
      assert.ok(stepTemplateIssues.length > 0, '3 行万能步骤模板必须被 findReadabilityIssues 拦截');
    });

    void it('blocks multiline boilerplate expected text and generic steps in evaluateEffectiveUiCase', () => {
      const boilerplateCase = buildUiCase({
        id: 'TC-UI-BOILERPLATE-001',
        steps: BOILERPLATE_MULTILINE_STEPS,
        expected: BOILERPLATE_MULTILINE_EXPECTED,
        actions: [
          {
            action: 'fill',
            target: '联系邮箱',
            locators: [{ by: 'role', role: 'textbox', name: '联系邮箱' }],
            value: 'mock-edge+test@demo.example.test',
          },
          {
            action: 'click',
            target: '保存资料',
            locators: [{ by: 'role', role: 'button', name: '保存资料' }],
          },
        ],
        assertions: [{ assertion: 'contains', expected: '资料已保存' }],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', boilerplateCase, {
        pageProfile: FORM_PAGE_PROFILE,
      });
      assert.equal(verdict.ok, false, '多行套话预期/万能步骤用例必须被 evaluateEffectiveUiCase 拦截');
      assert.ok(verdict.error instanceof EffectiveTestGateError);
    });
  });

  void describe('3. 技术词泄漏精准拦截 + 零误杀白名单', () => {
    void it('rejects CSS selectors and synthetic test tokens in prose fields', () => {
      const leakySamples = [
        ['#email', '在 #email 输入框填写有效邮箱地址'],
        ['#age', '在 #age 输入框填写年龄 28'],
        ['#checky', '勾选 #checky 同意服务条款复选框'],
        ['select[name=selectomatic]', '在 select[name=selectomatic] 下拉框选择标准选项'],
        ['qa_val_1', '在备注输入框填写 qa_val_1 并点击【保存资料】'],
      ];

      for (const [token, stepText] of leakySamples) {
        const issues = findReadabilityIssues({
          title: '编辑个人资料并提交',
          preconditions: '已登录并进入个人资料编辑页',
          steps: ['1. 打开个人资料编辑页', `2. ${stepText}`, '3. 查看保存后的页面反馈'],
          expected: '页面显示“保存成功”提示并回显更新后的资料内容',
        });
        assert.ok(issues.length > 0, `技术词 ${token} 必须被 findReadabilityIssues 拦截`);
      }
    });

    void it('allows valid hex colors (#ff3366, #fff) and mock email addresses without false positives', () => {
      const whitelistCases = [
        {
          title: '修改主题主色调为 #ff3366',
          preconditions: '已登录并进入外观主题设置页',
          steps: [
            '1. 打开外观主题设置页并确认当前默认主色调',
            '2. 在主色调输入框填写 #ff3366',
            '3. 点击【保存主题】并观察导航栏颜色变化',
          ],
          expected: '顶部导航栏更新为 #ff3366，页面提示“主题保存成功”',
        },
        {
          title: '重置卡片背景色为 #fff',
          preconditions: '已进入自定义卡片样式页',
          steps: [
            '1. 打开自定义卡片样式页查看当前深色背景',
            '2. 在背景色输入框填写 #fff',
            '3. 点击【应用样式】并核对预览区域',
          ],
          expected: '预览卡片背景恢复为 #fff，状态栏提示“样式已应用”',
        },
        {
          title: '更新联系邮箱并核验回显',
          preconditions: '已登录并进入个人资料编辑页',
          steps: [
            '1. 打开个人资料编辑页查看原联系邮箱',
            '2. 在联系邮箱输入框填写 mock-edge+test@demo.example.test',
            '3. 点击【保存资料】并刷新页面核对结果',
          ],
          expected: '页面提示“保存成功”且联系邮箱回显 mock-edge+test@demo.example.test',
        },
      ];

      for (const sample of whitelistCases) {
        const issues = findReadabilityIssues(sample);
        assert.deepEqual(issues, [], `白名单用例不应被误杀：${sample.title}`);
      }
    });
  });

  void describe('4. 因果有效性门禁 3 类漏洞封堵 + 合法用例放行', () => {
    void it('blocks interactive page cases with 3 prose steps but zero interactive actions', () => {
      const zeroActionCase = buildUiCase({
        id: 'TC-UI-ZERO-ACTION-001',
        steps: [
          '1. 打开个人资料编辑页检查输入框加载完成',
          '2. 核对联系邮箱输入框与保存按钮处于可见状态',
          '3. 检查页面底部版本信息完整展示',
        ],
        expected: '个人资料编辑页展示完整的表单项与保存按钮',
        actions: [{ action: 'goto', url: 'http://127.0.0.1:8787/profile/edit' }],
        assertions: [{ assertion: 'contains', expected: '编辑完成后点击保存' }],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', zeroActionCase, {
        pageProfile: FORM_PAGE_PROFILE,
      });
      assert.equal(verdict.ok, false, '交互页 3 步文档但 0 个交互动作必须被拦截');
      assert.ok(verdict.error instanceof EffectiveTestGateError);
    });

    void it('blocks cases whose only assertion is url_contains matching start_url', () => {
      const selfUrlCase = buildUiCase({
        id: 'TC-UI-SELF-URL-001',
        steps: [
          '1. 打开个人资料编辑页查看当前邮箱',
          '2. 在联系邮箱输入框填写 mock-edge+test@demo.example.test',
          '3. 点击【保存资料】按钮提交修改',
        ],
        expected: '提交后页面停留在编辑路径并提示保存完成',
        actions: [
          {
            action: 'fill',
            target: '联系邮箱',
            locators: [{ by: 'role', role: 'textbox', name: '联系邮箱' }],
            value: 'mock-edge+test@demo.example.test',
          },
          {
            action: 'click',
            target: '保存资料',
            locators: [{ by: 'role', role: 'button', name: '保存资料' }],
          },
        ],
        assertions: [{ assertion: 'url_contains', expected: '/profile/edit' }],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', selfUrlCase, {
        pageProfile: FORM_PAGE_PROFILE,
      });
      assert.equal(verdict.ok, false, '仅断言 url_contains 匹配自身 start_url 必须被拦截');
      assert.ok(verdict.error instanceof EffectiveTestGateError);
    });

    void it('blocks non-form stateful widget cases that only fill an input and assert its own value', () => {
      const selfEchoWidgetCase = buildUiCase({
        id: 'TC-UI-WIDGET-ECHO-001',
        title: '在筛选工具面板输入关键词',
        preconditions: '已进入筛选工具面板',
        startUrl: 'http://127.0.0.1:8787/tools/filter-panel',
        steps: [
          '1. 打开筛选工具面板并确认关键词输入框为空',
          '2. 在关键词输入框填写“订单查询”',
          '3. 核对关键词输入框中的文本内容',
        ],
        expected: '关键词输入框保留“订单查询”文本',
        actions: [
          {
            action: 'fill',
            target: '关键词',
            locators: [{ by: 'role', role: 'textbox', name: '关键词' }],
            value: '订单查询',
          },
        ],
        assertions: [
          {
            assertion: 'value',
            target: '关键词',
            locators: [{ by: 'role', role: 'textbox', name: '关键词' }],
            expected: '订单查询',
          },
        ],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', selfEchoWidgetCase, {
        pageProfile: STATEFUL_WIDGET_PROFILE,
      });
      assert.equal(verdict.ok, false, '非表单页仅 fill 后断言同输入框 value（无提交/点击）必须被拦截');
      assert.ok(verdict.error instanceof EffectiveTestGateError);
    });

    void it('allows a concrete multi-step interactive case with causal post-state assertion', () => {
      const validInteractiveCase = buildUiCase({
        id: 'TC-UI-VALID-INTERACTIVE-001',
        steps: [
          '1. 打开个人资料编辑页并确认原联系邮箱可见',
          '2. 在联系邮箱输入框填写 mock-edge+test@demo.example.test',
          '3. 点击【保存资料】并检查成功回显提示',
        ],
        expected: '页面显示“资料已保存：mock-edge+test@demo.example.test”提示信息',
        actions: [
          {
            action: 'fill',
            target: '联系邮箱',
            locators: [{ by: 'role', role: 'textbox', name: '联系邮箱' }],
            value: 'mock-edge+test@demo.example.test',
          },
          {
            action: 'click',
            target: '保存资料',
            locators: [{ by: 'role', role: 'button', name: '保存资料' }],
          },
        ],
        assertions: [
          { assertion: 'contains', expected: '资料已保存：mock-edge+test@demo.example.test' },
        ],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', validInteractiveCase, {
        pageProfile: FORM_PAGE_PROFILE,
      });
      assert.equal(verdict.ok, true, `合法多步交互用例应放行，实际错误：${verdict.error?.message ?? ''}`);
    });

    void it('allows a static display page case with rendered text assertion and zero controls', () => {
      const validStaticCase = buildUiCase({
        id: 'TC-UI-VALID-STATIC-001',
        title: '核对版本发布说明页正文渲染',
        preconditions: '已获取版本发布说明页访问地址',
        startUrl: 'http://127.0.0.1:8787/docs/release-notes',
        steps: [
          '1. 访问版本发布说明页',
          '2. 核对正文区域的最新更新摘要文案',
        ],
        expected: '页面完整展示“版本更新摘要已发布”正文内容',
        actions: [{ action: 'goto', url: 'http://127.0.0.1:8787/docs/release-notes' }],
        assertions: [{ assertion: 'contains', expected: '版本更新摘要已发布' }],
      });

      const verdict = evaluateEffectiveUiCase('hybrid-demo', validStaticCase, {
        pageProfile: STATIC_DISPLAY_PROFILE,
      });
      assert.equal(verdict.ok, true, `纯静态展示页合法用例应放行，实际错误：${verdict.error?.message ?? ''}`);
    });
  });

  void describe('5. IR 自动合成人话（case-prose-synthesizer.mjs）', () => {
    void it('detects missing prose via needsProseSynthesis and synthesizes readable Chinese prose with zero readability issues', async () => {
      const synthesizer = await import(
        '../../skills/autoskill/app/autoskill/case-prose-synthesizer.mts'
      );
      const { needsProseSynthesis, synthesizeHumanCaseProse } = synthesizer;

      assert.equal(needsProseSynthesis({}), true);
      assert.equal(needsProseSynthesis({ steps: [], expected: '' }), true);
      assert.equal(needsProseSynthesis({ steps: [MISSING_STEPS], expected: '' }), true);
      assert.equal(
        needsProseSynthesis({
          steps: ['1. 打开个人资料编辑页', '2. 填写联系邮箱并点击保存'],
          expected: '页面提示“保存成功”并回显新邮箱',
        }),
        false,
      );

      const synthesized = synthesizeHumanCaseProse({
        startUrl: 'http://127.0.0.1:8787/profile/edit',
        pageTitle: '个人资料编辑',
        controlLabels: {
          '#email': '联系邮箱',
          'select[name=selectomatic]': '通知方式',
          'button[type="submit"]': '保存资料',
        },
        automation: {
          start_url: 'http://127.0.0.1:8787/profile/edit',
          actions: [
            {
              action: 'fill',
              target: '#email',
              locators: [{ by: 'css', value: '#email' }],
              value: 'mock-edge+test@demo.example.test',
            },
            {
              action: 'select',
              target: 'select[name=selectomatic]',
              locators: [{ by: 'css', value: 'select[name=selectomatic]' }],
              value: '站内信',
            },
            {
              action: 'click',
              target: 'button[type="submit"]',
              locators: [{ by: 'css', value: 'button[type="submit"]' }],
            },
          ],
          assertions: [{ assertion: 'contains', expected: '资料保存成功' }],
        },
      });

      const rawSteps: unknown = synthesized?.steps;
      const stepList: string[] = Array.isArray(rawSteps)
        ? rawSteps.map((s) => String(s))
        : (typeof rawSteps === 'string' && rawSteps.trim() ? [rawSteps] : []);
      const expectedText = Array.isArray(synthesized?.expected)
        ? synthesized.expected.join('\n')
        : String(synthesized?.expected ?? '').trim();

      assert.ok(stepList.length > 0, '合成的中文步骤不能为空');
      assert.ok(expectedText.length > 0, '合成的中文预期不能为空');

      const combinedText = `${stepList.join('\n')}\n${expectedText}`;
      assert.match(combinedText, /[\u4e00-\u9fa5]/, '合成的步骤和预期必须包含中文描述');
      assert.equal(combinedText.includes('#email'), false, '合成人话不能泄漏 #email 选择器');
      assert.equal(combinedText.includes('select[name=selectomatic]'), false, '合成人话不能泄漏属性选择器');
      assert.equal(combinedText.includes('button[type="submit"]'), false, '合成人话不能泄漏按钮选择器');

      const issues = findReadabilityIssues({
        title: '个人资料编辑提交验证',
        preconditions: '已登录并进入个人资料编辑页',
        steps: synthesized.steps,
        expected: expectedText,
      });
      assert.deepEqual(issues, [], `IR 自动合成人话应 0 告警通过 findReadabilityIssues，实际：${issues.join('；')}`);
    });

    void it('reorders pre-armed dialog actions after trigger clicks and avoids raw mixed-script ID suffixes', async () => {
      const { synthesizeHumanCaseProse } = await import('../../skills/autoskill/app/autoskill/case-prose-synthesizer.mts');
      const synthesized = synthesizeHumanCaseProse({
        startUrl: 'http://127.0.0.1:8799/web/alerts.html',
        pageTitle: '弹窗测试页',
        automation: {
          actions: [
            { action: 'dialog', response: 'accept', prompt_text: '确认测试' },
            { action: 'click', locators: [{ by: 'xpath', value: "//a[@id='prompt']" }] },
            { action: 'click', locators: [{ by: 'xpath', value: "//button[@id='customWidget']" }] },
          ],
          assertions: [
            { assertion: 'contains', expected: 'Success!', locators: [{ by: 'xpath', value: "//p[@id='greeting']" }] },
            { assertion: 'contains', expected: 'A single line', locators: [{ by: 'xpath', value: "//p[@id='oneline']" }] },
          ],
        },
      });
      const clickIdx = synthesized.steps.findIndex((s) => s.includes('点击') && s.includes('输入弹窗'));
      const dialogIdx = synthesized.steps.findIndex((s) => s.includes('在浏览器提示框中输入'));
      assert.ok(clickIdx >= 0 && dialogIdx > clickIdx, `弹窗触发点击应排在提示框输入之前：${JSON.stringify(synthesized.steps)}`);
      const joined = `${synthesized.steps.join('\n')}\n${synthesized.expected.join('\n')}`;
      assert.equal(joined.includes('greeting控件'), false, '不应输出 greeting控件 混拼');
      assert.equal(joined.includes('oneline控件'), false, '不应输出 oneline控件 混拼');
      assert.equal(joined.includes('customWidget按钮'), false, '未命中词表的英文 ID 与中文名词之间应有空格分隔');
      assert.ok(joined.includes('customWidget 按钮'), `应包含空格分隔的英文 ID：${joined}`);
    });

    void it('synthesizes natural link navigation prose, humanizes ARIA attributes, and reorders multi-dialog runs', async () => {
      const { synthesizeHumanCaseProse } = await import('../../skills/autoskill/app/autoskill/case-prose-synthesizer.mts');
      const linkNav = synthesizeHumanCaseProse({
        startUrl: 'http://127.0.0.1:8799/web/ClickTest_testClicksASurroundingStrongTag.html',
        automation: {
          actions: [{ action: 'click', locators: [{ by: 'role', role: 'link', name: 'Click' }] }],
          assertions: [
            { assertion: 'url_contains', expected: 'xhtmlTest.html' },
            { assertion: 'contains', expected: 'XHTML Might Be The Future' },
          ],
        },
      });
      const linkExpected0 = linkNav.expected[0];
      assert.ok(linkExpected0 !== undefined, '链接跳转预期不能为空');
      assert.ok(linkExpected0.includes('点击后验证跳转到目标页'), `链接跳转应自然合成目标页核验：${linkExpected0}`);
      assert.ok(linkExpected0.includes('XHTML Might Be The Future'), '应合并目标页核心内容');
      assert.equal(linkExpected0.includes('xhtmlTest.html'), false, '不应泄漏原始 .html 文件名');
      assert.deepEqual(findReadabilityIssues({
        title: '加粗链接点击跳转验证',
        preconditions: '测试服务正常运行，加粗链接点击页可访问',
        steps: linkNav.steps,
        expected: linkNav.expected.join('\n'),
      }), []);

      const multiDialog = synthesizeHumanCaseProse({
        startUrl: 'http://127.0.0.1:8799/web/alerts.html',
        automation: {
          actions: [
            { action: 'dialog', response: 'accept', prompt_text: '第一段输入' },
            { action: 'dialog', response: 'accept', prompt_text: '第二段输入' },
            { action: 'click', locators: [{ by: 'css', value: '#double-prompt' }] },
          ],
          assertions: [
            { assertion: 'attribute', target: '折叠按钮', attribute: 'aria-expanded', expected: 'true' },
          ],
        },
      });
      const triggerIdx = multiDialog.steps.findIndex((s) => s.includes('点击「连续输入弹窗'));
      const firstDlgIdx = multiDialog.steps.findIndex((s) => s.includes('第一段输入'));
      const secondDlgIdx = multiDialog.steps.findIndex((s) => s.includes('第二段输入'));
      assert.ok(triggerIdx >= 0 && firstDlgIdx > triggerIdx && secondDlgIdx > firstDlgIdx, `连续预置弹窗均应排在触发点击之后：${JSON.stringify(multiDialog.steps)}`);
      const multiExpected0 = multiDialog.expected[0];
      assert.ok(multiExpected0 !== undefined, '多弹窗预期不能为空');
      assert.ok(multiExpected0.includes('已展开'), `ARIA 属性应翻译为自然中文状态：${multiExpected0}`);
      assert.equal(multiExpected0.includes('aria-expanded'), false, '不应泄漏 aria-expanded 原始属性名');
    });

    void it('rejects DOM/Playwright/IR technical leaks in findReadabilityIssues v2', () => {
      for (const leaky of ['调用 frame_enter 进入子框', '校验 document.querySelector 结果', '检查 shadowRoot 内容', '断言 not_contains 文本']) {
        const issues = findReadabilityIssues({
          title: '技术泄漏测试',
          preconditions: '已打开页面',
          steps: ['1. 打开页面', `2. ${leaky}`, '3. 核对结果'],
          expected: '页面展示预期业务文案',
        });
        assert.ok(issues.length > 0, `应拦截技术泄漏：${leaky}`);
      }
    });

    void it('never interpolates [object Object] when design.generate formats object-valued enum options', async () => {
      const { formatScenarioOptionValue } = await import('../../skills/autoskill/app/autoskill/server/coverage-routes.mts');
      assert.equal(formatScenarioOptionValue({ value: 'alpha', label: 'Alpha 选项' }), 'Alpha 选项');
      assert.equal(formatScenarioOptionValue([{ value: 'one', label: '第一项' }, { value: 'two', label: '第二项' }]), '第一项、第二项');
      assert.equal(formatScenarioOptionValue({ nested: { value: 'deep' } }), 'deep');
    });
  });
});
