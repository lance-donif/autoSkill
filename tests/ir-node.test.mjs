import assert from 'node:assert/strict';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import ticketDesk from '../skills/autoskill/examples/ticket-desk/oracles/v1.json' with { type: 'json' };
import caseSchema from '../skills/autoskill/references/case.schema.json' with { type: 'json' };
import todoCases from './fixtures/todomvc-ui-cases.json' with { type: 'json' };

const todo = todoCases.find((item) => item.id === 'TC-TODO-UI-002');
const todoAutomation = todo.extensions.automation;
const ui = (actions = [], assertions = []) => ({ start_url: '/', actions, assertions });
const css = (value) => ({ by: 'css', value });
const invalid = (message) => ({ name: 'ValueError', message });

function assertCaseShape(caseObject) {
  for (const key of caseSchema.required) assert.ok(Object.hasOwn(caseObject, key), key);
  for (const key of Object.keys(caseObject)) assert.ok(Object.hasOwn(caseSchema.properties, key), key);
  assert.equal(caseObject.schema_version, todo.schema_version);
  assert.ok(caseSchema.properties.schema_version.enum.includes(caseObject.schema_version));
  assert.match(caseObject.extensions.internal_id, /^uid-[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}$/);
}

test('keeps the builder and replay entry points available as named ESM exports', () => {
  assert.deepEqual(Object.keys(builder), ['api_case', 'ui_case']);
  assert.deepEqual(Object.keys(ir), [
    'ACTIONS', 'ACTION_NAMES', 'ASSERTIONS', 'ASSERTION_NAMES', 'LOCATOR_KINDS', 'LOCATOR_LABELS', 'RAND', 'VARIABLE',
    '_check_locator', 'absolute_url', 'check_origin', 'describe', 'describe_locator', 'expand', 'ignore_https_errors', 'is_replayable', 'is_safe_upload_path',
    'locators', 'origin_of', 'set_rand', 'set_variables', 'unresolved_variables', 'validate', 'validate_setup',
    'variable_references', 'with_expansion_scope',
  ].sort());
  assert.deepEqual(Object.keys(ir.ACTION_NAMES).sort(), Object.keys(ir.ACTIONS).sort());
  assert.deepEqual(Object.keys(ir.ASSERTION_NAMES).sort(), Object.keys(ir.ASSERTIONS).sort());
});

test('catalog replayability accepts persisted TodoMVC cases and classifies legacy kinds', () => {
  assert.equal(todoCases.length, 20);
  for (const item of todoCases) {
    assert.equal(ir.validate(item.extensions.automation), undefined, item.id);
    assert.equal(ir.is_replayable(item), true, item.id);
  }
  assert.equal(ir.is_replayable({ kind: 'api', extensions: null }), true);
  assert.equal(ir.is_replayable({ kind: 'manual' }), false);
  assert.equal(ir.is_replayable({ kind: 'ui', extensions: { automation: ui([{ action: 'click' }]) } }), false);
  assert.equal(ir.is_replayable({ extensions: { automation: ui() } }), true);
  assert.throws(() => ir.is_replayable({ extensions: null }), { name: 'AttributeError' });
});

test('builds a UI case with replay intact and functional prose awaiting confirmation', () => {
  const first = builder.ui_case(todo.id, todo.title, todoAutomation);
  assertCaseShape(first);
  assert.deepEqual(first, {
    schema_version: '1.1.0', id: todo.id, kind: 'ui', revision: 1, lifecycle: 'active', requirement_ids: ['REQ-RECORDED'],
    module: '未分组', title: todo.title, priority: 'P1', preconditions: '【待确认：必要的功能前置条件】',
    steps: ['【待确认：功能测试步骤尚未提供】；自动化动作和接口请求保留在执行明细。'],
    test_data: `仅合成数据；凭据以 \${ENV:名称} 引用`,
    expected: '1. 【待确认：有来源支持的预期结果】；技术断言不是已编写的功能测试预期。',
    source: 'autoskill record', risk: 'write', tags: [],
    extensions: { internal_id: first.extensions.internal_id, automation: todoAutomation },
  });
  assert.equal(first.extensions.automation, todoAutomation);
  assert.notEqual(first.extensions.internal_id, builder.ui_case(todo.id, todo.title, todoAutomation).extensions.internal_id);
  assert.throws(() => builder.ui_case(todo.id, todo.title, {}), invalid('自动化步骤缺少 start_url'));
});

test('builds a Ticket Desk API case and preserves executable objects and design provenance', () => {
  const source = 'Ticket Desk oracles/v1.json';
  const headers = { 'content-type': 'application/json', authorization: `\${ENV:TICKET_TOKEN}` };
  const params = { include: 'summary' };
  const json = { title: '退款待审核-{{RAND}}', priority: ticketDesk.create.priority };
  const assertions = { status: ticketDesk.create.status, json_equals: { '/state': ticketDesk.create.initial_state } };
  const extract = { ticket_id: '/id' };
  const depends_on = ['TC-AUTH-001'];
  const tags = ['ticket-desk'];
  const design = {
    description: '高优先级工单创建。', preconditions: '客服已登录。', module: '工单管理', priority: ' 高 ',
    steps: '1. 输入客户诉求。\r\n标题取唯一值。\r\n2. 提交工单。\r\n',
    expected: ['1. 工单已生成。', '2. 状态为待处理。'], requirement_ids: [ticketDesk.requirement_id],
    source: { file: source, revision: ticketDesk.revision },
  };
  const result = builder.api_case('TC-TD-001', 'POST /api/tickets', 'POST', '/api/tickets', assertions, {
    headers, params, json, extract, depends_on, tags, category: '功能', source, risk: 'write',
    traffic: 'business', test_case_document: design,
  });
  assertCaseShape(result);
  for (const key of caseSchema.allOf[0].then.required) assert.ok(Object.hasOwn(result, key), key);
  assert.equal(result.title, '【待确认：具体功能测试目标】');
  assert.equal(result.module, '工单管理');
  assert.equal(result.priority, 'P0');
  assert.equal(result.source_ref, source);
  assert.equal(result.api_source, 'browser');
  assert.deepEqual(result.steps, ['1. 输入客户诉求。\n标题取唯一值。', '2. 提交工单。']);
  assert.equal(result.expected, '1. 工单已生成。\n2. 状态为待处理。');
  assert.deepEqual(result.requirement_ids, [ticketDesk.requirement_id]);
  assert.equal(result.preconditions, '客服已登录。');
  assert.deepEqual(result.extensions, {
    internal_id: result.extensions.internal_id, category: '功能', depends_on, extract, traffic: 'business', test_case_document: design,
  });
  assert.equal(result.headers, headers);
  assert.equal(result.params, params);
  assert.equal(result.json, json);
  assert.equal(result.assertions, assertions);
  assert.equal(result.extensions.extract, extract);
  assert.notEqual(result.extensions.depends_on, depends_on);
  assert.notEqual(result.tags, tags);
  design.source.revision = 2;
  result.requirement_ids.push('OTHER');
  assert.equal(result.extensions.test_case_document.source.revision, ticketDesk.revision);
  assert.deepEqual(result.extensions.test_case_document.requirement_ids, [ticketDesk.requirement_id]);
});

test('keeps API risk defaults, optional field omission, and explicit falsey JSON bodies', () => {
  const risks = { GET: 'read', HEAD: 'read', OPTIONS: 'read', DELETE: 'delete', POST: 'write', PUT: 'write', PATCH: 'write', get: 'write' };
  for (const [method, risk] of Object.entries(risks)) {
    const item = builder.api_case('A', ' 查询 /api/items', method, '/api/items', { status: 200 }, {
      headers: {}, params: {}, form: {}, extract: {}, json: null, tags: [], depends_on: [],
    });
    assertCaseShape(item);
    assert.equal(item.title, ' 查询 /api/items');
    assert.equal(item.method, method);
    assert.equal(item.risk, risk);
    for (const key of ['headers', 'params', 'form', 'json']) assert.equal(Object.hasOwn(item, key), false, key);
    assert.deepEqual(item.extensions, { internal_id: item.extensions.internal_id, traffic: 'business' });
  }
  for (const json of [false, 0, '', [], {}]) {
    const result = builder.api_case('A', '查询工单', 'DELETE', '/ticket', { status: 200 }, { json, risk: 'read' });
    assert.equal(result.json, json);
    assert.equal(result.risk, 'read');
  }
  const form = { username: 'mock_sample' };
  const result = builder.api_case('A', '提交表单', 'POST', '/form', { status: 204 }, { form, api_source: 'inferred', traffic: 'resource' });
  assert.equal(result.form, form);
  assert.equal(result.api_source, 'inferred');
  assert.equal(builder.api_case('A', 'OPTİONS /form', 'OPTIONS', '/form', { status: 204 }).title,
    '【待确认：具体功能测试目标】');
  assert.equal(result.extensions.traffic, 'resource');
});

test('keeps document arrays verbatim and copies functional metadata independently', () => {
  const design = { steps: ['  打开任务板。 ', '创建任务。'], expected: ' 任务可见。 ', priority: '中' };
  const result = builder.ui_case('U', '新建任务', todoAutomation, { module: '任务板', risk: 'read', test_case_document: design });
  assert.equal(result.module, '任务板');
  assert.equal(result.risk, 'read');
  assert.equal(result.priority, 'P1');
  assert.equal(result.expected, design.expected);
  assert.deepEqual(result.steps, design.steps);
  result.extensions.test_case_document.steps[0] = '不同文本';
  assert.equal(result.steps[0], design.steps[0]);
});

test('rejects malformed prose and raw HTTP or browser instructions in the functional design', () => {
  const automation = ui([{ action: 'click', selector: '#save' }]);
  const error = '功能测试步骤需要描述具体业务操作，不能只保存 HTTP 路径或浏览器指令';
  const examples = [
    [[], '功能用例设计必须是对象'],
    [{ description: ' \u0085' }, '功能用例设计的 description 必须是非空文字'],
    [{ preconditions: ['已登录'] }, '功能用例设计的 preconditions 必须是非空文字'],
    [{ expected: ['完成', ' '] }, '功能用例设计的 expected 必须是非空文字或文字数组'],
    [{ steps: ' \r\n' }, '功能用例设计的 steps 必须是非空文字或文字数组'],
    [{ steps: ['1. 打开 /', '2. 点击 选择器 #save'] }, error],
    [{ steps: '١. GET /api/tickets\n٢. POST https://example.test/tickets' }, error],
  ];
  for (const [test_case_document, message] of examples) {
    assert.throws(() => builder.ui_case('U', '新建任务', automation, { test_case_document }), invalid(message));
  }
});

test('normalizes legacy locator fields after recorded candidates and preserves shallow copy semantics', () => {
  const original = { by: 'role', role: 'textbox', name: '订单号', unique: true, anchor: css('#entry') };
  const step = { locators: [original], selector: 'xpath=.//input', placeholder: '请输入', role: 'textbox' };
  const result = ir.locators(step);
  assert.deepEqual(result, [original, { by: 'xpath', value: './/input' }, { by: 'placeholder', value: '请输入' },
    { by: 'role', role: 'textbox', name: null }]);
  assert.notEqual(result[0], original);
  assert.equal(result[0].anchor, original.anchor);
  assert.deepEqual(ir.locators({ locators: [[['by', 'css'], ['value', '#saved']]], selector: '#next' }), [css('#saved'), css('#next')]);
  assert.throws(() => ir.locators({ locators: null }), { name: 'TypeError', message: "'NoneType' object is not iterable" });
  assert.throws(() => ir.locators({ selector: null }), { name: 'AttributeError' });
});

test('checks individual navigation and verification locators with the supplied project label', () => {
  const locator = { by: 'role', role: 'button', name: '订单', unique: true, anchor: css('#entry') };
  assert.equal(ir._check_locator(locator, 'nav_locators[0]'), undefined);
  assert.throws(() => ir._check_locator({ ...locator, nth: 0 }, 'verify_locators[1]'),
    invalid('verify_locators[1]：唯一控件定位需要带名称的角色，不能指定匹配序号'));
  assert.throws(() => ir._check_locator(null, 'nav_locators[0]'),
    invalid('nav_locators[0]：定位方式必须是 testid / role / label / placeholder / text / css / xpath 之一'));
});

test('describes representative actions and assertions using exact legacy Chinese wording', () => {
  assert.equal(ir.describe_locator({ by: 'role', role: 'button', name: '提交', nth: 1 }), 'button「提交」 第2个');
  assert.equal(ir.describe_locator({ by: 'text', value: '待审核', nth: 0 }), '文字 待审核 第1个');
  const cases = [
    [{ action: 'goto', url: '/orders' }, '打开 /orders'],
    [{ action: 'fill', placeholder: '用户名', value: `\${ENV:USERNAME}` }, `在 占位提示 用户名 输入「\${ENV:USERNAME}」`],
    [{ action: 'press', key: 'Enter', key_target: 'active' }, '按键 Enter（当前焦点）'],
    [{ action: 'press', key: 'Tab', selector: '#entry' }, '按键 Tab（选择器 #entry）'],
    [{ action: 'tab_sync', tabs: { active: 't2' } }, '跟随新窗口或关闭返回 t2'],
    [{ assertion: 'attribute', selector: '#entry', attribute: 'disabled', expected: false }, '选择器 #entry 的属性 disabled 为「False」'],
    [{ assertion: 'checked', selector: '#ok', expected: false }, '选择器 #ok 未勾选'],
    [{ assertion: 'checked', selector: '#ok' }, '选择器 #ok 已勾选'],
    [{ assertion: 'visible', selector: '#ok' }, '选择器 #ok 可见'],
    [{ assertion: 'url_contains', expected: '#/active' }, '地址包含「#/active」'],
  ];
  for (const [step, expected] of cases) assert.equal(ir.describe(step), expected);
});

test('accepts nested contexts, unique roles, captcha targets, and transition inheritance', () => {
  const context = [{ kind: 'frame', locators: [css('iframe')] }, { kind: 'shadow', locators: [css('#panel')] }];
  const xpath = { by: 'xpath', value: './/input', xpath_anchor: '#fieldset' };
  const automation = ui([
    { action: 'captcha', locators: [xpath], context, image: [css('#captcha-image')], image_context: [] },
    { assertion: 'min_count', selector: '.ticket', expected: `\${ENV:EXPECTED_COUNT}` },
    { action: 'tab_new', tab: 't01', url: '/ticket' },
    { action: 'tab_sync', tabs: { active: 't2', opened: [{ id: 't2' }], closed: ['t01'] } },
    { action: 'tab_close', tab: 't2', active: 't3' },
  ], [{
    assertion: 'value', context, locators: [xpath, { by: 'role', role: 'textbox', name: '工单', unique: true, anchor: css('#fieldset') }],
    expected: '已提交', mode: 'always', timeout_seconds: 15, stable_for_seconds: 0.25,
    transition_from: { assertion: 'value', expected: '草稿' },
  }]);
  const snapshot = structuredClone(automation);
  assert.equal(ir.validate(automation), undefined);
  assert.deepEqual(automation, snapshot);
});

test('validates required fields and locators with baseline error order', () => {
  assert.throws(() => ir.validate([]), invalid('用例没有可回放的自动化步骤'));
  assert.throws(() => ir.validate({ start_url: '' }), invalid('自动化步骤缺少 start_url'));
  assert.throws(() => ir.validate({ start_url: '/', actions: null }), invalid('actions 与 assertions 必须是数组'));
  assert.equal(ir.validate({ start_url: ' ' }), undefined);
  assert.equal(ir.validate(ui([{ action: 'fill', selector: 'input', value: null }])), undefined);
  for (const op of ['constructor', 'toString', '__proto__', 'evaluate']) {
    assert.throws(() => ir.validate(ui([{ action: op }])), invalid(`第 1 步：不支持的动作；只接受 ${Object.keys(ir.ACTIONS).join(' / ')}`));
  }
  const examples = [
    [{ action: 'fill' }, '（fill）缺少 value'],
    [{ action: 'click' }, '（click）缺少定位'],
    [{ action: 'click', selector: '' }, '：定位缺少 value'],
    [{ action: 'click', role: '' }, '：role 定位缺少 role'],
    [{ action: 'click', locators: [{ ...css('input'), nth: true }] }, '：nth 必须是从 0 开始的整数'],
    [{ action: 'click', locators: [{ ...css('input'), context: [] }] }, '：context 应声明在步骤上，不能嵌入定位候选'],
    [{ action: 'click', locators: [{ by: 'role', role: 'button', unique: true }] }, '：唯一控件定位缺少名称'],
    [{ action: 'click', locators: [{ by: 'role', role: 'button', name: '新建', nth: 0, unique: true }] }, '：唯一控件定位需要带名称的角色，不能指定匹配序号'],
    [{ action: 'click', locators: [{ by: 'role', role: 'button', name: '新建', unique: true, anchor: { ...css('#entry'), nth: 0 } }] }, '：唯一控件的锚点需要有效的 CSS 或测试标识'],
    [{ action: 'click', locators: [{ by: 'xpath', value: '//input', xpath_anchor: '#form' }] }, '：带元素锚点的 XPath 必须以 . 开始'],
    [{ action: 'click', locators: [{ ...css('input'), xpath_anchor: '#form' }] }, '：xpath_anchor 必须是 XPath 的非空 CSS 元素锚点'],
  ];
  for (const [step, suffix] of examples) assert.throws(() => ir.validate(ui([step])), invalid('第 1 步' + suffix));
});

test('reports step context, captcha, timing, count, and transition boundaries', () => {
  const examples = [
    [{ action: 'reload', context: null }, '第 1 步：context 必须是有序的 frame / shadow 路径数组'],
    [{ action: 'reload', context: [{ kind: 'iframe', locators: [] }] }, '第 1 步：第 1 层上下文必须是 frame 或 shadow'],
    [{ action: 'reload', context: [{ kind: 'frame', locators: [] }] }, '第 1 步：第 1 层上下文缺少 locators'],
    [{ action: 'captcha', selector: '#code', image: [] }, '第 1 步：验证码图片必须包含定位候选'],
    [{ action: 'captcha', selector: '#code', image: [css('#image')], image_context: {} }, '第 1 步 验证码图片：context 必须是有序的 frame / shadow 路径数组'],
    [{ assertion: 'visible', selector: '#ready', mode: 'once' }, '第 1 步：mode 只能是 eventually 或 always'],
    [{ assertion: 'visible', selector: '#ready', transition_from: { assertion: 'hidden', timeout_seconds: 0 } }, '第 1 步：transition_from 必须是没有时间配置的普通断言'],
    [{ assertion: 'visible', selector: '#ready', transition_from: { assertion: 'hidden', locators: [] } }, '第 1 步 的来源状态（hidden）缺少定位'],
  ];
  for (const [step, message] of examples) assert.throws(() => ir.validate(ui([step])), invalid(message));
  for (const value of [NaN, Infinity, -0.1, true, null, '0']) {
    assert.throws(() => ir.validate(ui([], [{ assertion: 'title', expected: 'OK', timeout_seconds: value }])),
      invalid('第 1 条断言：timeout_seconds 必须是有限的非负秒数'));
  }
  for (const expected of [false, -1, 0.5, '0', '{{n}}', `\${ENV:N}\n`]) {
    assert.throws(() => ir.validate(ui([], [{ assertion: 'min_count', selector: 'li', expected }])),
      invalid('第 1 条断言：count 断言需要非负整数'));
  }
});

test('checks tab ids and tab-change metadata on any step', () => {
  const examples = [
    [{ tab: 't0' }, '标签页编号必须是 t1、t2 这样的格式'],
    [{ active: 't１' }, '标签页编号必须是 t1、t2 这样的格式'],
    [{ tabs: {} }, '标签页变化缺少有效的 active'],
    [{ tabs: { active: 't1', opened: null } }, 'opened 必须为数组'],
    [{ tabs: { active: 't1', closed: null } }, 'closed 必须为数组'],
    [{ tabs: { active: 't1', opened: [{ id: 't2', url: 1 }] } }, '新标签页格式无效'],
    [{ tabs: { active: 't1', closed: ['t-1'] } }, '关闭标签页格式无效'],
  ];
  for (const [fields, message] of examples) {
    assert.throws(() => ir.validate(ui([{ action: 'reload', ...fields }])), invalid(`第 1 步：${message}`));
  }
});

test('keeps the baseline decimal conversion limit for tab IDs and diagnostic ports', () => {
  const digits = '0'.repeat(4299) + '1';
  assert.equal(ir.validate(ui([{ action: 'tab_switch', tab: `t${digits}` }])), undefined);
  assert.equal(ir.check_origin(`https://example.test:${digits}/`, []), undefined);
  const expected = invalid('Exceeds the limit (4300 digits) for integer string conversion: value has 4301 digits; use sys.set_int_max_str_digits() to increase the limit');
  assert.throws(() => ir.validate(ui([{ action: 'tab_switch', tab: `t0${digits}` }])), expected);
  assert.throws(() => ir.check_origin(`ftp://example.test:0${digits}/`, []), expected);
});

test('validates frozen setup versions, single-tab restrictions, and independent assertions', () => {
  const stage = ui([{ assertion: 'title', expected: '工作台', oracle: { source: 'requirement' } }]);
  const saved = { case_id: 'LOGIN', revision: 1, content_hash: 'a'.repeat(64), automation: stage };
  assert.equal(ir.validate_setup(stage), undefined);
  assert.equal(ir.validate({ ...todoAutomation, setup_cases: [saved] }), undefined);
  for (const changes of [{ case_id: '' }, { revision: true }, { revision: 0 }, { content_hash: 'A'.repeat(64) }, { content_hash: 'a'.repeat(63) }]) {
    assert.throws(() => ir.validate({ ...ui(), setup_cases: [{ ...saved, ...changes }] }), invalid('前置用例需要编号、版本和内容哈希'));
  }
  assert.throws(() => ir.validate({ ...ui(), setup_cases: {} }), invalid('setup_cases 必须是按执行顺序排列的已保存用例版本'));
  assert.throws(() => ir.validate_setup({ ...stage, setup_cases: [] }), invalid('前置用例的所有阶段需按执行顺序保存'));
  assert.throws(() => ir.validate_setup(ui([{ action: 'tab_new', tab: 't2', url: '/' }], stage.actions)), invalid('同页前置用例暂只支持单标签页操作'));
  assert.throws(() => ir.validate_setup(ui([], [{ assertion: 'title', expected: '现场文本', oracle: { source: 'observation' } }])),
    invalid('前置用例需要独立页面断言'));
});

test('expands nested values once and tracks unique references without inspecting keys', () => {
  const template = {
    '{{ignoredKey}}': 'id-{{RAND}}-{{tenant}}',
    headers: [`\${ENV:SECRET}`, '{{disabled}}/{{zero}}/{{empty}}/{{none}}/{{other}}', '{{malformed-name}} {{0}}', null, 0],
    followup: '{{next}} {{tenant}}', description: '{{flags}}',
  };
  assert.deepEqual(ir.variable_references(template), ['RAND', 'tenant', 'disabled', 'zero', 'empty', 'none', 'other', 'next', 'flags']);
  ir.with_expansion_scope(() => {
    ir.set_rand('$&-{{suffix}}');
    ir.set_variables({ tenant: 'blue', suffix: '07', disabled: false, zero: 0, empty: '', none: null, next: '{{later}}', flags: [true, { ok: false }] });
    const expanded = ir.expand(template);
    assert.deepEqual(expanded, {
      '{{ignoredKey}}': 'id-$&-07-blue',
      headers: [`\${ENV:SECRET}`, 'False/0//None/{{other}}', '{{malformed-name}} {{0}}', null, 0],
      followup: '{{later}} blue', description: "[True, {'ok': False}]",
    });
    assert.deepEqual(ir.unresolved_variables(expanded), ['other', 'later']);
    assert.equal(template['{{ignoredKey}}'], 'id-{{RAND}}-{{tenant}}');
    const onlyOwn = JSON.parse('{"__proto__":"own"}');
    ir.set_rand('');
    ir.set_variables(onlyOwn);
    assert.equal(ir.expand('{{__proto__}} {{constructor}}'), 'own {{constructor}}');
    ir.set_variables({ RAND: 'named-fallback' });
    assert.equal(ir.expand('{{RAND}}'), 'named-fallback');
    ir.set_variables(null);
    assert.equal(ir.expand('{{RAND}}'), '{{RAND}}');
  });
});

test('parallel runs and nested scopes restore independent random tokens and variable maps', async () => {
  const barrier = Promise.withResolvers();
  const atBarrier = Promise.withResolvers();
  const template = '{{RAND}}/{{tenant}}/{{exclusive}}';
  const blue = ir.with_expansion_scope(async () => {
    ir.set_rand('blue1');
    ir.set_variables({ tenant: 'blue', exclusive: 'blue-only' });
    atBarrier.resolve();
    await barrier.promise;
    const nested = await ir.with_expansion_scope(async () => {
      assert.equal(ir.expand(template), template);
      ir.set_rand('nested');
      await Promise.resolve();
      return ir.expand(template);
    });
    assert.equal(nested, 'nested/{{tenant}}/{{exclusive}}');
    return ir.expand(template);
  });
  await atBarrier.promise;
  const green = ir.with_expansion_scope(async () => {
    ir.set_variables({ tenant: 'green' });
    ir.set_rand('green1');
    const expected = 'green1/green/{{exclusive}}';
    const expanded = ir.expand(template);
    barrier.resolve();
    assert.equal(expanded, expected);
    await blue;
    return ir.expand(template);
  });
  assert.deepEqual(await Promise.all([blue, green]), ['blue1/blue/blue-only', 'green1/green/{{exclusive}}']);
  assert.equal(ir.expand(template), template);
});

test('a rejected nested scope restores the outer token and the live variables reference', async () => {
  await ir.with_expansion_scope(async () => {
    const values = { extracted: 'original' };
    ir.set_rand('outer');
    ir.set_variables(values);
    await assert.rejects(ir.with_expansion_scope(async () => {
      ir.set_rand('inner');
      ir.set_variables({ extracted: 'private' });
      await Promise.resolve();
      assert.equal(ir.expand('{{RAND}}/{{extracted}}'), 'inner/private');
      throw new Error('nested replay failed');
    }), /nested replay failed/);
    values.extracted = 'updated';
    assert.equal(ir.expand('{{RAND}}/{{extracted}}'), 'outer/updated');
  });
  assert.equal(ir.expand('{{RAND}}/{{extracted}}'), '{{RAND}}/{{extracted}}');
});

test('resolves relative paths and rebases only the exact recorded authority and scheme', () => {
  const base = 'https://NEW.test:443/env/';
  const recorded = 'HTTPS://old.test:443/recording';
  const examples = [
    ['/ticket?q=x y#tab', 'https://NEW.test:443/env/ticket?q=x y#tab'],
    ['//cdn.example.test/asset', 'https://NEW.test:443/env/cdn.example.test/asset'],
    ['../t/./%2e/%2e%2e/任务', 'https://NEW.test:443/t/%2e/%2e%2e/任务'],
    ['/x//y/../', 'https://NEW.test:443/env/x/'],
    ['?q=1#step', 'https://NEW.test:443/env/?q=1#step'],
    ['HTTPS://old.test:443/a/../b?x=1#anchor', 'https://NEW.test:443/a/../b?x=1#anchor'],
    ['https://old.test:443', 'https://NEW.test:443'],
    ['https://OLD.test:443/a', 'https://OLD.test:443/a'],
    ['https://old.test/a', 'https://old.test/a'],
    ['http://old.test:443/a', 'http://old.test:443/a'],
    ['about:blank', 'about:blank'],
  ];
  for (const [url, expected] of examples) assert.equal(ir.absolute_url(url, base, recorded), expected, url);
  assert.equal(ir.absolute_url('/', base), base);
  assert.equal(ir.absolute_url('https://example.test/ ', ''), 'https://example.test/ ');
  assert.throws(() => ir.absolute_url('/tickets', ''), invalid('用例使用了相对地址，但项目没有设置目标地址'));
});

test('returns raw origins and applies legacy URL shape checks with credential-safe messages', () => {
  assert.equal(ir.origin_of('  HTTPS://MiXeD.test:443/a?q=x#h'), 'https://MiXeD.test:443');
  assert.equal(ir.origin_of('/ticket'), '://');
  assert.equal(ir.origin_of('https://[::1]:443/a'), 'https://[::1]:443');
  assert.equal(ir.origin_of('about:blank'), 'about://');
  for (const url of ['https://other.example.test/a', 'about:blank', 'data:,ok', 'blob:https://other.example.test/x', 'https://:@other.example.test/']) {
    assert.equal(ir.check_origin(url, ['https://base.example.test']), undefined, url);
  }
  assert.throws(() => ir.check_origin('http://mock-user:mock-pass@MiXeD.test:080/path', []), {
    name: 'PermissionError', message: '地址 http://mixed.test:80 格式无效或含内嵌凭据',
  });
  assert.throws(() => ir.check_origin('ftp://my.test/path', []), { name: 'PermissionError', message: '地址 ftp://my.test 格式无效或含内嵌凭据' });
  assert.throws(() => ir.check_origin('/ticket', []), { name: 'PermissionError', message: '地址 : 格式无效或含内嵌凭据' });
  assert.throws(() => ir.check_origin('https://[::1/bad', []), invalid('Invalid IPv6 URL'));
  assert.throws(() => ir.check_origin('https://mock-user:mock-pass@my＠host/', []),
    invalid("netloc 'my＠host' contains invalid characters under NFKC normalization"));
});

test('TLS defaults distinguish public, private, and link-local addresses and respect overrides', () => {
  const ip4 = (...octets) => octets.join('.');
  for (const host of [ip4(10, 0, 0, 1), ip4(127, 0, 0, 1), ip4(172, 16, 0, 1), ip4(172, 31, 255, 255), ip4(192, 168, 0, 1), ip4(169, 254, 1, 2),
    'DEV-PORTAL', `site.${'LOCAL'}.`, 'app.internal', 'app.lan', 'app.localhost', '[::1]', '[fd00::1]', '[fea0::1%eth0]',
    `[::ffff:${ip4(192, 168, 0, 1)}]`, '[0:0:0:0:0:ffff:a00:102]']) {
    const config = { base_url: `https://${host}:8443/login` };
    assert.equal(ir.ignore_https_errors(config), true, host);
    assert.equal(ir.ignore_https_errors({ ...config, ignore_https_errors: false }), false, host);
  }
  for (const base_url of [`https://${ip4(172, 15, 1, 1)}`, `https://${ip4(172, 32, 1, 1)}`, `https://${ip4(198, 51, 100, 1)}`, 'https://0.0.0.0', `https://${ip4(10, 0, 0, '01')}`,
    'https://public.local.test', 'https://[::ffff:c633:6401]', 'https://[2001:db8::1]', `http://${ip4(192, 168, 1, 1)}`, 'about:blank', '']) {
    assert.equal(ir.ignore_https_errors({ base_url }), false, base_url);
    assert.equal(ir.ignore_https_errors({ base_url, ignore_https_errors: true }), true, base_url);
  }
  assert.equal(ir.ignore_https_errors({ base_url: 'https://intranet.localhost', ignore_https_errors: null }, 'https://www.example.test'), false);
  assert.equal(ir.ignore_https_errors({ base_url: 'https://www.example.test' }, 'https://intranet.localhost'), true);
});
