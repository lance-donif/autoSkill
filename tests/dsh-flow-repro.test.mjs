// Regressions for the failures that kept the DSH direct-test flow from finishing; no browser needed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { attachContext } from '../plugin/host-context.mjs';
import { MODEL_TASK_OPERATIONS, TASK_OPERATIONS } from '../plugin/host-operations.mjs';
import { HostService } from '../plugin/host-service.mjs';
import { toolDefinitions } from '../plugin/host-tools.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import { loginAccount } from '../skills/autoskill/app/autoskill/case-document.mjs';
import { blindPrompt } from '../scripts/dsh-harness.mjs';
import { crudCoverage, crudProfile, untestedControls } from '../skills/autoskill/app/autoskill/control-playbooks.mjs';
import { diffPageLines } from '../skills/autoskill/app/autoskill/page-view.mjs';

const click = (name) => ({ action: 'click', locators: [{ by: 'role', role: 'button', name }] });
const fill = (name, value) => ({ action: 'fill', value, locators: [{ by: 'role', role: 'textbox', name }] });
const check = (expected, assertion = 'contains') => ({ assertion, expected, locators: [{ by: 'css', value: 'body' }] });

test('crudProfile classifies recorded flows by what they do, not by their titles', () => {
  const create = { actions: [click('创建智能体'), fill('智能体名称', '盲测{{random}}'), click('确定'), check('盲测{{random}}')] };
  assert.deepEqual(crudProfile(create).ops, ['create'], 'an entry button that also reads like a submit still opens a create block');
  const inlineCreate = { actions: [fill('待办内容', '买菜{{random}}'), click('添加'), check('买菜{{random}}')] };
  assert.deepEqual(crudProfile(inlineCreate).ops, ['create']);
  const update = { actions: [fill('系统提示词', '你是测试助手'), click('保存配置'), check('配置已保存')] };
  assert.deepEqual(crudProfile(update).ops, ['update']);
  const createThenEdit = { actions: [...create.actions.slice(0, 3), fill('系统提示词', 'x'), click('保存配置'), check('配置已保存')] };
  assert.deepEqual(crudProfile(createThenEdit).ops, ['create', 'update']);
  const search = { actions: [fill('按智能体名称搜索', '盲测{{random}}'), check('盲测{{random}}')] };
  assert.deepEqual(crudProfile(search).ops, ['read']);
  const remove = { actions: [click('删除'), click('确认删除'), check('暂无匹配的智能体')] };
  assert.deepEqual(crudProfile(remove).ops, ['delete']);
  const cancelled = { actions: [click('删除'), click('取消'), check('盲测')] };
  assert.deepEqual(crudProfile(cancelled).ops, [], 'a cancelled delete deletes nothing');
  const negative = { actions: [click('创建智能体'), click('确定'), check('智能体名称不能为空')] };
  assert.deepEqual(crudProfile(negative), { ops: [], negative: true });
  assert.deepEqual(crudProfile({ actions: create.actions.slice(0, 3) }).ops, [], 'a flow without an assertion proves nothing');

  const coverage = crudCoverage([
    { module: '智能体管理', extensions: { crud: crudProfile(create) } },
    { module: '智能体管理', extensions: { crud: crudProfile(search) } },
    { module: '登录', extensions: { crud: { ops: [], negative: false } } },
  ]);
  assert.deepEqual(coverage, [{ module: '智能体管理', tested: ['create', 'read'], missing: ['update', 'delete'] }]);
});

test('draft builtins stay stable and live values are written back as tokens', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-draft-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = browserDraft.ensureBuiltins('sess-a', () => ({ random: 'a1b2c3d4' }), { root });
  const second = browserDraft.ensureBuiltins('sess-a', () => ({ random: 'ffffffff' }), { root });
  assert.deepEqual(second, first, 'one random value per data chain, or the search step would look for a record that was never created');

  browserDraft.appendStep('sess-a', fill('智能体名称', '盲测a1b2c3d4'), { isWrite: true, tokenValues: { '{{random}}': 'a1b2c3d4' }, root });
  browserDraft.appendStep('sess-a', check('盲测a1b2c3d4'), { root });
  const draft = browserDraft.readDraft('sess-a', { root });
  assert.equal(draft.steps[0].value, '盲测{{random}}');
  assert.equal(draft.steps[1].expected, '盲测{{random}}', 'a literal expectation would fail the next replay, which creates a new name');

  browserDraft.endChain('sess-a', { root });
  assert.equal(browserDraft.readDraft('sess-a', { root }).builtins, null, 'after the record is deleted the next create needs a fresh name');
});

test('three unresponsive-browser failures in a row are counted so the gate can open', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-draft-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(browserDraft.noteEnvFailure('sess-b', { root }), 1);
  assert.equal(browserDraft.noteEnvFailure('sess-b', { root }), 2);
  browserDraft.appendStep('sess-b', click('确定'), { root });
  assert.equal(browserDraft.noteEnvFailure('sess-b', { root }), 1, 'a step that worked resets the streak');
});

function hostService(t, respond) {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-host-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const posts = [];
  const service = new HostService({ workspace, cwd: workspace, env: {}, origin: 'http://127.0.0.1:9' }, {
    fetch: (url, options = {}) => {
      const { pathname } = new URL(url);
      if (pathname === '/api/host/context') {
        return new Response(JSON.stringify({ status: 'ready', context_revision: 'rev', binding: { id: 'b1', task_session_id: 't1', project_id: 'proj-mock' },
          selection: { binding_id: 'b1', revision: 1 }, bindings: { items: [], page: { total: 1 } }, runs: { items: [], page: { total: 0 } }, reports: [] }), { status: 200 });
      }
      if (options.method === 'POST') {
        const body = JSON.parse(options.body);
        posts.push({ pathname, body });
        return respond(pathname, body, posts.length);
      }
      return new Response('{}', { status: 200 });
    },
  });
  return { service, posts };
}

const agent = { session: { id: 'session-mock-0001' } };

test('reusing the example request_id never stalls the model', async (t) => {
  const { service, posts } = hostService(t, (pathname, _body, n) => new Response(JSON.stringify({ ok: true, n, pathname }), { status: 200 }));
  const submit = (title) => service.task(agent, { operation: 'case.submit', request_id: 's1', payload: { module: '智能体管理', title } });

  const first = await submit('验证新增');
  const second = await submit('验证查询');
  assert.equal(first.request_state, 'completed');
  assert.equal(second.request_state, 'completed', 'a different case under the copied key is the next case, not a conflict');
  const again = await submit('验证查询');
  assert.notEqual(again.data.n, second.data.n, 'same key and payload can still be a new draft (e.g. logging in again), so it must reach the server');
  assert.equal(posts.filter((post) => post.pathname === '/api/cases/submit').length, 3);
  const explicit = { operation: 'case.submit', request_id: 'x1', payload: { title: '显式动作', actions: [{ action: 'goto', url: 'http://127.0.0.1/' }] } };
  const explicitFirst = await service.task(agent, explicit);
  assert.equal((await service.task(agent, explicit)).data.n, explicitFirst.data.n, 'a self-contained payload is still an idempotent retry');

  const build = () => service.task(agent, { operation: 'report.build', request_id: 'r1', payload: {} });
  const firstBuild = await build();
  const secondBuild = await build();
  assert.notEqual(secondBuild.data.n, firstBuild.data.n, 'report.build must run again: the first answer may have been a coverage bounce or a timeout');
  assert.equal(posts.filter((post) => post.pathname === '/api/reports/build').length, 2);
});

test('a rejected request tells the model to fix and retry, not to go looking for the original operation', async (t) => {
  const { service } = hostService(t, () => new Response(JSON.stringify({ code: 'validation_error', error: '还没有录到任何操作' }), { status: 400 }));
  const rejected = await service.task(agent, { operation: 'case.submit', request_id: 's1', payload: { title: '验证新增' } });
  assert.equal(rejected.request_state, 'failed');
  assert.doesNotMatch(rejected.recovery.note, /不要换键/);
  assert.equal(rejected.recovery.resource, undefined);
});

test('the model-facing tool surface no longer advertises the plan flow', () => {
  const taskTool = toolDefinitions({}).find((definition) => definition.name === 'autoskill_task');
  assert.deepEqual(taskTool.parameters.properties.operation.enum, MODEL_TASK_OPERATIONS);
  assert.equal(MODEL_TASK_OPERATIONS.some((operation) => operation.startsWith('plan.')), false);
  assert.ok(TASK_OPERATIONS.includes('plan.write'), 'legacy callers keep working');
  assert.doesNotMatch(taskTool.description, /plan\.(?:write|append)/);
  assert.match(taskTool.description, /新增.*查询.*编辑.*删除/);
});

test('status bar names the missing operations and a blocked session is told to deliver, not to retry', () => {
  const taskTool = toolDefinitions({}).find((definition) => definition.name === 'autoskill_task');
  const stepStatus = (extra) => ({ project_id: 'proj-mock', design_cases: 0, executed_cases: 0, published_cases: 0, staged_cases: 2, unverified_writes: 0, browser_open: true, ...extra });
  const pending = taskTool.output.render({}, { version: 1, operation: 'case.submit', request_state: 'completed', identity: {},
    data: { step_status: stepStatus({ gate: 'PENDING_VERIFY', can_stop: false, crud_gaps: [{ module: '智能体管理', tested: ['新增'], missing: ['编辑', '删除'] }] }) } })[0].text;
  assert.match(pending, /智能体管理 未测 编辑、删除/);
  assert.match(pending, /不要结束/);

  const blocked = taskTool.output.render({}, { version: 1, operation: 'case.submit', request_state: 'completed', identity: {},
    data: { step_status: stepStatus({ gate: 'BLOCKED', can_stop: true }) } })[0].text;
  assert.match(blocked, /阻塞放行/);
  assert.match(blocked, /report\.build.*2 条/);
  assert.match(blocked, /不要反复重试/);
});

test('page views stay small enough that the DSH pruner never cuts them and the compaction threshold is reached later', () => {
  const browserTool = toolDefinitions({}).find((definition) => definition.name === 'autoskill_browser');
  const lines = Array.from({ length: 120 }, (_, index) => '- generic "' + '智能体名称'.repeat(12) + index + '" [ref=e' + index + '] hint="icon:icon-mock; img:mock" clickable [cursor:pointer]');
  const snapshot = browserTool.output.render({}, { ok: true, data: { origin: 'http://127.0.0.1:8793/', removedRefs: lines.map((_, index) => '@e' + index), snapshot: lines.join('\n') } })[0].text;
  assert.ok(snapshot.length < 4500, 'snapshot view is ' + snapshot.length + ' chars');
  const view = JSON.parse(snapshot.split('\n[步骤状态]')[0]).data;
  assert.equal(view.removedRefs, undefined);
  assert.match(view.snapshot, /^- generic "[^"]{41}" \[ref=e0\]$/m, 'long names are cut, the ref survives, decoration is dropped');
  assert.match(view.snapshot, /中间省略 \d+ 行.*-s/);
  assert.match(view.snapshot, /\[ref=e119\]$/, 'the tail survives: dialogs and dropdowns are appended last in the DOM');
  const roomy = browserTool.output.render({}, { ok: true, view_chars: 8000, draft_steps: 3, gate: 'PENDING_VERIFY', can_stop: false,
    data: { origin: 'http://127.0.0.1:8793/', snapshot: lines.join('\n') } })[0].text;
  assert.ok(roomy.length > 7000 && roomy.length < 8192 + 900, 'with the compaction switch on the view is ' + roomy.length + ' chars');
  assert.doesNotMatch(roomy.split('\n[')[0], /view_chars|draft_steps|can_stop/, 'bookkeeping is not shown to the model');

  const controls = Array.from({ length: 80 }, (_, index) => ({ tag: 'div', role: 'generic', label: '控件' + index, selector: 'div.mock > div:nth-of-type(' + index + ')',
    click_target: 'css=div.mock-container > div.mock-list > div.mock-item:nth-of-type(' + index + ')', source: 'custom_clickable', in_shadow: false, in_global_nav: index > 40 }));
  const discover = browserTool.output.render({}, { ok: true, data: { url: 'http://127.0.0.1:8793/', visible_controls: controls, hover_revealed: [], file_inputs: [], dialogs: [],
    required_playbooks: [{ id: 'form_input_validation', required_scenarios: [{ name: '必填项留空提交拦截', description: '说明'.repeat(200) }] }], summary: { visible_count: 80 } } })[0].text;
  assert.ok(discover.length < 4500, 'discover view is ' + discover.length + ' chars');
  assert.match(discover, /generic \\"控件0\\" → css=div\.mock-container/);
  assert.match(discover, /form_input_validation：必填项留空提交拦截/);
});

test('an action answers with what it changed, and a browser step carries one short progress line', () => {
  const before = ['- banner', '  - button "创建智能体" [ref=e1]', '- list', '  - listitem [level=1]', '    - StaticText "存量智能体"', '    - button "去配置" [ref=e2]'];
  const opened = [...before, '- dialog "创建智能体"', '  - generic', '    - textbox "智能体名称 *" [ref=e3]', '    - button "确定" [ref=e4]'];
  assert.deepEqual(diffPageLines(before, opened), [['+', 'dialog "创建智能体"'], ['+', 'textbox "智能体名称 *" [ref=e3]'], ['+', 'button "确定" [ref=e4]']]);
  assert.deepEqual(diffPageLines(before, before), [], 'nothing changed is an empty list, rendered as an explicit sentence');
  const typed = opened.with(8, '    - textbox "智能体名称 *" [ref=e3]: 盲测a1b2');
  assert.deepEqual(diffPageLines(opened, typed), [['=', 'dialog "创建智能体"'], ['+', 'textbox "智能体名称 *" [ref=e3]: 盲测a1b2']], 'a new value is one row, not a removal plus an addition');
  const rerendered = before.with(5, '    - button "去配置" [ref=e9]');
  assert.deepEqual(diffPageLines(opened, rerendered).map(([mark]) => mark), ['-', '-', '-', '='], 'a re-render with new refs is not reported as new content');
  assert.match(diffPageLines(opened, rerendered).at(-1)[1], /编号变了/);

  const browserTool = toolDefinitions({}).find((definition) => definition.name === 'autoskill_browser');
  const status = { project_id: 'proj-mock', design_cases: 0, published_cases: 0, staged_cases: 4, unverified_writes: 3, gate: 'PENDING_VERIFY', can_stop: false, browser_open: true };
  const step = (extra, changes = diffPageLines(before, opened)) => browserTool.output.render({ args: ['click', '@e1'] },
    { ok: true, draft_steps: 3, gate: 'PENDING_VERIFY', can_stop: false, data: { clicked: '@e1', changes }, step_status: { ...status, ...extra } })[0].text;
  const clicked = step({});
  assert.match(clicked, /"changes":\["\+ dialog \\"创建智能体\\"","\+ textbox \\"智能体名称 \*\\" \[ref=e3\]"/);
  assert.match(clicked, /\n\[进度\] 已保存 4 条 \| 本条已操作 3 步$/);
  assert.ok(clicked.split('\n[进度]')[1].length < 120);
  assert.doesNotMatch(clicked, /未完成门禁|draft_steps|示例/, 'the stop notice and the example belong to task results, not to every click');
  assert.match(step({}, []), /"changes":"页面没有变化"/);
  assert.match(step({ required_next: 'x' }), /断言已通过，现在调 case\.submit 保存本条$/);
  assert.match(step({ unverified_writes: 12 }), /本条已操作 12 步还没保存.*\["restart"\]/);
  assert.match(step({ unverified_writes: 0, crud_gaps: [{ module: '智能体', tested: ['新增'], missing: ['查询', '删除'] }] }), /已保存 4 条 \| 智能体 未测 查询、删除$/);
  const many = step({}, Array.from({ length: 200 }, (_, index) => ['+', 'button "新按钮' + index + '" [ref=e' + (index + 10) + ']']));
  assert.ok(many.length < 3200, 'a flood of changes is cut: ' + many.length);
  assert.match(many, /还有 \d+ 处变化，用 \[\\"snapshot\\"\] 看完整页面/);
  const openedPage = browserTool.output.render({ args: ['open', 'http://127.0.0.1:8793/'] }, { ok: true, data: { url: 'http://127.0.0.1:8793/' }, step_status: status })[0].text;
  assert.match(openedPage, /\[步骤状态\] 项目:proj-mock/, 'opening a page still confirms the bound project and the next step');
});

test('nothing the model reads talks about drafts or tells it to start with an interactive-only snapshot', () => {
  const prompt = blindPrompt();
  assert.doesNotMatch(prompt, /草稿/);
  assert.doesNotMatch(prompt, /"snapshot","-i"\]|snapshot -i/);
  assert.match(prompt, /\["restart"\]/);
  assert.match(prompt, /changes/);
});

test('the session summary is re-sent only when something the model acts on changes, not on every draft step', async () => {
  let handler = null;
  const ctx = { on: (_name, listener) => { handler = listener; } };
  const summary = { gate: 'PENDING_VERIFY', can_stop: false, staged_cases: 0, published_cases: 0, unverified_writes: 1 };
  let revision = 0;
  const service = { context: () => { revision += 1; return Promise.resolve({ host_session_id: 'session-mock', status: 'bound', context_revision: 'rev-' + revision,
    binding: { id: 'binding-mock', task_session_id: 'dsh-mock', project_id: 'proj-mock', workflow_id: null }, selection: { binding_id: 'binding-mock', revision: 1 },
    bindings: { items: [{ id: 'binding-mock' }], page: { total: 1 } }, runs: { items: [] }, reports: [], pending: { runs: 0 }, summary: { ...summary } }); } };
  attachContext(ctx, service);
  const seen = [];
  const agent = { session: { surface: { nodes: seen.map((_, index) => index) }, eventAt: (index) => seen[index] } };
  const step = async () => {
    agent.session.surface.nodes = seen.map((_, index) => index);
    const decision = await handler({ agent, turn: 1, signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter', messages: [] }));
    for (const entry of decision.messages) seen.push({ type: 'user/message', data: entry });
    return decision.messages.length;
  };
  assert.equal(await step(), 1, 'first step carries the summary');
  summary.unverified_writes = 2;
  assert.equal(await step(), 0, 'another click changes context_revision but nothing the model acts on');
  summary.staged_cases = 1;
  assert.equal(await step(), 1, 'a staged case is a material change');
  const text = seen.at(-1).data.content[0].text;
  assert.ok(text.length < 1200, 'summary is ' + text.length + ' chars');
  assert.doesNotMatch(text, /runtime-context|CLI case submit/);
  assert.match(text, /report\.build/);
});

test('page gaps name the controls no saved case has used: statuses and settings, not only the four CRUD verbs', () => {
  const controls = {
    '/agent_config': [
      { role: 'button', name: '返回' }, { role: 'button', name: '保存草稿' }, { role: 'button', name: '发布' }, { role: 'button', name: '下线' },
      { role: 'textbox', name: '开场白 *' }, { role: 'switch', name: '联网搜索' }, { role: 'tab', name: '知识库' },
      { role: 'option', name: '科技创新域' }, { role: 'button', name: '3' },
      { role: 'button', name: '一条很长很长的列表数据名称用来模拟行内按钮不应该被点名出来' },
    ],
    '/list': [{ role: 'button', name: '创建智能体' }, { role: 'button', name: '取消' }],
  };
  const edited = { extensions: { automation: { actions: [
    { action: 'click', locators: [{ by: 'role', role: 'button', name: '创建智能体' }] },
    { action: 'fill', locators: [{ by: 'label', value: '开场白' }, { by: 'role', role: 'textbox', name: '开场白 *' }], value: 'x' },
    { action: 'click', locators: [{ by: 'role', role: 'button', name: '保存草稿' }] },
  ] } } };
  // One edit case leaves the status buttons and the other settings of the page untested; navigation, paging, options and row data are not functions.
  assert.deepEqual(untestedControls(controls, [edited]), [{ page: '/agent_config', missing: ['发布', '下线', '联网搜索', '知识库'], total: 4 }]);
  const published = { extensions: { automation: { actions: [{ action: 'click', locators: [{ by: 'role', role: 'button', name: '发布' }] }] } } };
  assert.deepEqual(untestedControls(controls, [edited, published])[0].missing, ['下线', '联网搜索', '知识库']);
  assert.deepEqual(untestedControls(controls, [edited], { perPage: 2 })[0], { page: '/agent_config', missing: ['发布', '下线'], total: 4 });
});

test('the test checklist is owned by the server: registered once, ticked by saved cases, kept when a session is interrupted', async () => {
  const { readScope, readScopeSource, scopeProgress, setScope, tickScope } = await import('../skills/autoskill/app/autoskill/test-scope.mjs');
  const { Workbook } = await import('../skills/autoskill/app/autoskill/xlsx.mjs');
  const { packZip } = await import('../skills/autoskill/app/autoskill/zip.mjs');
  const { writeFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'autoskill-scope-'));
  try {
    const progress = () => scopeProgress(readScope('proj-mock', { root }));
    // The same title twice is one item.
    assert.equal(setScope('proj-mock', ['验证新增智能体成功', '验证发布智能体后状态为已发布', '验证新增智能体成功'], { root }).items.length, 2);
    assert.equal(tickScope('proj-mock', { title: '新增智能体成功', caseId: 'TC-UI-001' }, { root }).n, 1, 'a case is matched to its item by what the title says');
    assert.equal(tickScope('proj-mock', { title: '验证导出报表', caseId: 'TC-UI-009' }, { root }), null, 'a case outside the list ticks nothing');
    assert.deepEqual(progress(), { total: 2, done: 1, remaining: [{ n: 2, title: '验证发布智能体后状态为已发布' }] });
    // A new session after an interruption registers the same list again and keeps the progress.
    setScope('proj-mock', ['验证新增智能体成功', '验证发布智能体后状态为已发布'], { root });
    assert.equal(progress().done, 1);
    assert.equal(setScope('proj-mock', ['验证下线智能体'], { append: true, root }).items.length, 3);
    // A different list is a new task.
    setScope('proj-mock', ['验证下线智能体'], { root });
    assert.deepEqual(progress(), { total: 1, done: 0, remaining: [{ n: 1, title: '验证下线智能体' }] });
    assert.throws(() => setScope('proj-mock', [], { root }), /items.*file/);

    // A user's test-case workbook: a banner row above the header, steps and expected results in multi-line cells.
    const book = new Workbook();
    book.active.append(['Mock 平台测试用例']);
    book.active.append(['用例标识', '用例名称', '功能需求追踪', '前置条件', '测试步骤', '预期结果']);
    book.active.append(['FT-CFG-001', '验证修改开场白后保存成功', '智能体配置', '已进入配置页', '1. 填写开场白\n2. 点击【保存】', '2. 显示已保存']);
    book.active.append(['FT-CFG-002', '验证删除智能体需确认', '智能体配置', '', '1. 点击【删除】', '1. 弹出确认框']);
    book.active.append(['', '', '', '', '', '']);
    const sheetFile = join(root, 'mock-cases.xlsx');
    book.save(sheetFile);
    const read = readScopeSource(sheetFile);
    assert.equal(read.kind, 'cases');
    assert.deepEqual(read.items.map((item) => item.title), ['验证修改开场白后保存成功', '验证删除智能体需确认']);
    const listed = setScope('proj-mock', read.items, { source: 'cases', root }).items;
    assert.deepEqual(listed[0], { n: 1, title: '验证修改开场白后保存成功', module: '智能体配置', preconditions: '已进入配置页', steps: ['1. 填写开场白', '2. 点击【保存】'], expected: ['2. 显示已保存'] });
    assert.equal(tickScope('proj-mock', { item: 2, caseId: 'TC-UI-002' }, { root }).title, '验证删除智能体需确认', 'an item number wins over the title');
    assert.equal(progress().remaining[0].steps.length, 2, 'the next item carries the steps the user wrote');

    // A requirement document comes back as text, a page at a time.
    const wordFile = join(root, 'mock-requirement.docx');
    writeFileSync(wordFile, packZip([{ name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>智能体可以发布</w:t></w:r></w:p><w:p><w:r><w:t>发布后可以下线 &amp; 再发布</w:t></w:r></w:p></w:body></w:document>' }]));
    assert.deepEqual(readScopeSource(wordFile), { kind: 'text', text: '智能体可以发布\n发布后可以下线 & 再发布', total_chars: 21 });
    const longFile = join(root, 'mock-requirement.md');
    writeFileSync(longFile, '需'.repeat(7000));
    const first = readScopeSource(longFile);
    assert.equal(first.text.length, 6000);
    assert.equal(first.next_offset, 6000);
    const rest = readScopeSource(longFile, { offset: first.next_offset });
    assert.equal(rest.text.length, 1000);
    assert.equal(rest.next_offset, undefined);
    assert.throws(() => readScopeSource('mock-requirement.md'), /绝对路径/);
    const other = join(root, 'mock.pdf');
    writeFileSync(other, 'x');
    assert.throws(() => readScopeSource(other), /只能读/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the status line counts the checklist down and the task tool offers scope.set', () => {
  const taskTool = toolDefinitions({}).find((definition) => definition.name === 'autoskill_task');
  assert.ok(MODEL_TASK_OPERATIONS.includes('scope.set'));
  assert.equal(taskTool.parameters.properties.payload.properties.item.type, 'integer');
  assert.match(taskTool.description, /scope\.set/);
  const scope = { total: 12, done: 3, remaining: [{ n: 4, title: '验证发布智能体后状态为已发布', steps: ['1. 点击【发布】'], expected: ['1. 状态显示已发布'] }, { n: 5, title: '验证下线智能体' }] };
  const rendered = taskTool.output.render({ operation: 'case.submit' }, { version: 1, request_state: 'completed', operation: 'case.submit', identity: {},
    data: { step_status: { staged_cases: 3, published_cases: 0, design_cases: 0, gate: 'PENDING_VERIFY', can_stop: false, scope } } })[0].text;
  assert.match(rendered, /清单已测 3\/12。现在测第 4 条：验证发布智能体后状态为已发布（步骤：1\. 点击【发布】；预期：1\. 状态显示已发布）/);
  assert.match(rendered, /item:4/);
  assert.match(rendered, /之后是 5\. 验证下线智能体/);
  const finished = taskTool.output.render({ operation: 'case.submit' }, { version: 1, request_state: 'completed', operation: 'case.submit', identity: {},
    data: { step_status: { staged_cases: 12, published_cases: 0, design_cases: 0, gate: 'PENDING_VERIFY', can_stop: false, scope: { total: 12, done: 12, remaining: [] } } } })[0].text;
  assert.match(finished, /清单 12\/12 全部测完.*report\.build/);
});

test('a verb in the title counts only when the recorded flow could have done it; pass-through pages are not named', () => {
  const check = { assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: '删除成功' };
  // An icon-only delete button and a search box named by its placeholder carry no verb of their own.
  const iconDelete = { actions: [{ action: 'click', locators: [{ by: 'xpath', value: ".//*[@id='app']/*[local-name()='button'][1]" }] }], assertions: [check] };
  assert.deepEqual(crudProfile(iconDelete).ops, [], 'the actions alone cannot tell this is a delete');
  assert.deepEqual(crudProfile(iconDelete, { title: '验证删除智能体' }).ops, ['delete']);
  const search = { actions: [{ action: 'fill', locators: [{ by: 'xpath', value: "//input[@placeholder='输入智能体名称']" }], value: 'x' }], assertions: [{ ...check, expected: '共 1 条' }] };
  assert.deepEqual(crudProfile(search, { title: '验证按名称查询智能体' }).ops, ['read']);
  assert.deepEqual(crudProfile({ actions: [], assertions: [check] }, { title: '验证删除智能体' }).ops, [], 'a title cannot claim an operation the flow has no action for');
  assert.deepEqual(crudProfile({ ...iconDelete, assertions: [{ ...check, expected: '删除失败' }] }, { title: '验证删除智能体' }).ops, [], 'a negative case still covers nothing');

  const controls = {
    '/home': [{ role: 'button', name: '进入平台' }, { role: 'button', name: '消息中心' }, { role: 'tab', name: '算力仓库' }],
    '/list': [{ role: 'button', name: '创建智能体' }, { role: 'textbox', name: '输入智能体名称' }, { role: 'button', name: '导出' }],
  };
  const used = (name) => ({ action: 'click', locators: [{ by: 'xpath', value: `//button[normalize-space(.)='${name}']` }] });
  const flow = { extensions: { automation: { actions: [used('进入平台'), used('创建智能体'), { action: 'fill', locators: [{ by: 'xpath', value: "//input[@placeholder='输入智能体名称']" }], value: 'x' }] } } };
  assert.deepEqual(untestedControls(controls, [flow]), [{ page: '/list', missing: ['导出'], total: 1 }], 'the home page was only passed through');
});

test('a name the page cuts short replays as the start of the generated value', async () => {
  const ir = await import('../skills/autoskill/app/autoskill/replay/ir.mjs');
  const seen = ir.with_expansion_scope(() => ir.expand(['数据{{random}}', "//div[normalize-space(.)='数据{{random_head:4}}...']"]));
  const full = seen[0].slice(2);
  assert.match(full, /^[0-9a-f]{6}$/);
  assert.equal(seen[1], `//div[normalize-space(.)='数据${full.slice(0, 4)}...']`);
});

test('the report account comes from the login case: the first filled field that is not a password', () => {
  const xpath = (value) => [{ by: 'xpath', value }];
  const login = (actions) => ({ extensions: { automation: { actions } } });
  const user = { action: 'fill', value: 'mock_user', locators: xpath("//input[@placeholder='请输入账号']") };
  const pass = { action: 'fill', value: 'MockPass!001', locators: xpath("//input[@placeholder='请输入密码']") };
  assert.equal(loginAccount(login([user, pass, { action: 'click', locators: xpath("//button[normalize-space(.)='登录']") }])), 'mock_user');
  assert.equal(loginAccount(login([pass, user])), 'mock_user', 'field order does not decide');
  const bare = (value) => ({ action: 'fill', value, locators: xpath('/html/body/form/input') });
  assert.equal(loginAccount(login([bare('mock_user'), bare('MockPass!001')])), 'mock_user', 'unnamed fields fall back to the first one');
  assert.equal(loginAccount(login([pass])), '', 'a lone password field is never shown as the account');
  assert.equal(loginAccount(null), '');
});
