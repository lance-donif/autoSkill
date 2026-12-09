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
import { crudCoverage, crudProfile } from '../skills/autoskill/app/autoskill/control-playbooks.mjs';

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
  const { service } = hostService(t, () => new Response(JSON.stringify({ code: 'validation_error', error: '草稿中尚无已核实动作' }), { status: 400 }));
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
  assert.match(pending, /禁止早停/);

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
  assert.match(view.snapshot, /其余 \d+ 项已省略.*-s/);

  const controls = Array.from({ length: 80 }, (_, index) => ({ tag: 'div', role: 'generic', label: '控件' + index, selector: 'div.mock > div:nth-of-type(' + index + ')',
    click_target: 'css=div.mock-container > div.mock-list > div.mock-item:nth-of-type(' + index + ')', source: 'custom_clickable', in_shadow: false, in_global_nav: index > 40 }));
  const discover = browserTool.output.render({}, { ok: true, data: { url: 'http://127.0.0.1:8793/', visible_controls: controls, hover_revealed: [], file_inputs: [], dialogs: [],
    required_playbooks: [{ id: 'form_input_validation', required_scenarios: [{ name: '必填项留空提交拦截', description: '说明'.repeat(200) }] }], summary: { visible_count: 80 } } })[0].text;
  assert.ok(discover.length < 4500, 'discover view is ' + discover.length + ' chars');
  assert.match(discover, /generic \\"控件0\\" → css=div\.mock-container/);
  assert.match(discover, /form_input_validation：必填项留空提交拦截/);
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
