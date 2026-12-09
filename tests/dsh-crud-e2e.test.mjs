// Real-Chromium end-to-end run of the DSH direct-test flow through the three host tools, exactly as the model drives them:
// login with captcha -> create / edit / search / delete on one record -> report.build -> Excel + report + bug list + replayable cases.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startHarness } from '../scripts/dsh-harness.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { MOCK_LOGIN, makeServer } from '../skills/autoskill/examples/agent-studio/server.mjs';

const execFileAsync = promisify(execFile);
const VALIDATOR = resolve('skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs');
const IDLE_TTL_MS = 6000;

function liveSkip() {
  try {
    return browserConfig.agentBrowser() && browserConfig.chrome() ? false : '缺少 agent-browser 或 Chromium';
  } catch (error) {
    return `缺少 agent-browser 或 Chromium：${error.message}`;
  }
}

async function fixture(t, { login = false, bugs = [], idleTtlMs = null } = {}) {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  const workspace = mkdtempSync(join(sandboxes, 'dsh-crud-'));
  const site = await makeServer(0, '127.0.0.1', { login, bugs });
  const harness = await startHarness({ workspace, idleTtlMs });
  t.after(async () => {
    await harness.close();
    site.closeAllConnections();
    await new Promise((done) => site.close(done));
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const browser = async (...args) => (await harness.call('autoskill_browser', { args })).text;
  const task = async (operation, requestId, payload = {}) => {
    const result = await harness.call('autoskill_task', { operation, request_id: requestId, payload });
    return { text: result.text, data: result.value?.data ?? {}, state: result.value?.request_state, value: result.value };
  };
  const snap = async () => {
    const text = await browser('snapshot', '-i');
    return JSON.parse(text.split('\n[进度]')[0]).data.snapshot;
  };
  const ref = (snapshot, pattern) => {
    const line = snapshot.split('\n').find((candidate) => pattern.test(candidate));
    const match = /ref=(e\d+)/.exec(line ?? '');
    assert.ok(match, `snapshot has no element matching ${pattern}:\n${snapshot}`);
    return `@${match[1]}`;
  };
  const signIn = async () => {
    const page = await snap();
    await browser('fill', ref(page, /textbox "账号"/), MOCK_LOGIN.username);
    await browser('fill', ref(page, /textbox "密码"/), MOCK_LOGIN.password);
    await browser('captcha', 'auto', ref(page, /textbox "验证码"/));
    await browser('click', ref(page, /button "登录"/));
    const landed = await snap();
    await browser('assert', 'contains', ref(landed, /heading "Agent Studio/), 'Agent Studio');
    return task('case.submit', 's0', { title: '账号登录', as_login: true, steps: ['1. 输入账号、密码与验证码并登录'], expected: ['1. 登录成功进入智能体工作台'] });
  };
  return { base: `http://127.0.0.1:${site.serverPort}`, harness, browser, task, snap, ref, signIn, site };
}

function workbookText(file) {
  const book = loadWorkbook(file);
  try {
    const sheet = book.getSheet('功能测试用例');
    const cells = [];
    for (let r = 1; r <= sheet.max_row; r += 1) for (let c = 1; c <= 14; c += 1) cells.push(String(sheet.cell(r, c).value ?? ''));
    return cells.join('\n');
  } finally {
    book.close();
  }
}

const caseBody = (title, steps, expected, extra = {}) => ({ module: '智能体管理', title, steps, expected, ...extra });

test('model-facing flow: login once, walk create/edit/search/delete on one record, deliver the three files and replayable cases', { skip: liveSkip(), timeout: 600_000 }, async (t) => {
  const { base, harness, browser, task, snap, ref, signIn } = await fixture(t, { login: true, idleTtlMs: IDLE_TTL_MS });

  await browser('open', `${base}/`);
  const login = await signIn();
  assert.equal(login.state, 'completed', login.text);

  // A menu item rendered as a bare <div> with only a framework click listener (no role, no cursor) must still get a ref.
  await browser('eval', "(() => { const item = document.createElement('div'); item.textContent = '裸菜单项'; item._vei = { onClick() {} };"
    + " item.addEventListener('click', () => { item.textContent = '裸菜单项已点'; }); document.body.prepend(item); return 1; })()");
  await browser('click', ref(await snap(), /generic "裸菜单项"/));
  assert.match(await snap(), /generic "裸菜单项已点"/);
  assert.equal(login.data.verdict?.result, 'passed', `a saved case is replayed on the spot, the login case included: ${login.text}`);

  // The model thinks for a while: the idle window closes the browser and the login with it.
  await delay(IDLE_TTL_MS + 2500);
  const afterIdle = await browser('snapshot', '-i');
  assert.match(afterIdle, /没有运行中的浏览器/);
  assert.match(afterIdle, /case\.submit\(as_login:true\)/, 'the error must tell the model how to get back on track');
  await browser('open', `${base}/`);
  const relogin = await signIn();
  assert.equal(relogin.data.reused_login, true, `logging in again must reuse the login case, not be rejected or stored twice: ${relogin.text}`);

  // Create, with a name that is new on every replay.
  let page = await snap();
  await browser('click', ref(page, /button "创建智能体"/));
  page = await snap();
  await browser('fill', ref(page, /textbox "智能体名称"/), '回归智能体{{random}}');
  await browser('select', ref(page, /combobox "所属业务域"/), '企业服务域');
  await browser('fill', ref(page, /textbox "智能体功能描述"/), '端到端回归创建');
  await browser('click', ref(page, /button "确定"/));
  page = await snap();
  const liveName = /heading "(回归智能体[0-9a-f]+)"/.exec(page)?.[1];
  assert.ok(liveName, `the created agent heading should show the expanded name:\n${page}`);
  const createAssert = await browser('assert', 'contains', ref(page, /heading "回归智能体/), '回归智能体{{random}}');
  assert.match(createAssert, /"passed":true/, 'the same {{random}} must resolve to the value that was typed');
  const created = await task('case.submit', 's1', caseBody('验证新增智能体成功', ['1. 点击创建智能体', '2. 填写名称、业务域与描述', '3. 点击确定'], ['1. 弹出创建弹窗', '2. 表单可填写', '3. 进入配置页并显示新名称']));
  assert.equal(created.state, 'completed', created.text);
  assert.match(created.text, /未测 查询、编辑、删除/, 'the status bar names what is still missing');
  assert.equal(created.data.verdict?.result, 'passed', created.text);
  assert.match(created.text, /不要结束/, 'saved cases without a report must keep the stop gate closed');

  // Asking for the report too early is bounced exactly once.
  const early = await task('report.build', 'r1');
  assert.equal(early.data.status, 'coverage_incomplete', early.text);
  assert.deepEqual(early.data.missing[0].missing, ['查询', '编辑', '删除']);

  // Edit: the model copies the example key again; that must simply be the next case.
  page = await snap();
  await browser('fill', ref(page, /textbox "系统提示词"/), '你是一名严谨的测试助手');
  await browser('click', ref(page, /button "保存配置"/));
  await browser('assert', 'contains', 'body', '配置已保存');
  const edited = await task('case.submit', 's1', caseBody('验证编辑智能体配置并保存', ['1. 填写系统提示词', '2. 点击保存配置'], ['1. 可输入', '2. 提示配置已保存']));
  assert.equal(edited.state, 'completed', edited.text);
  assert.equal(edited.data.data_chain?.ended, false, 'the edit case replays the create case first');

  // Search for the record that was just created.
  page = await snap();
  await browser('click', ref(page, /link "← 返回智能体列表"/));
  page = await snap();
  await browser('fill', ref(page, /textbox "按智能体名称搜索"/), '回归智能体{{random}}');
  page = await snap();
  assert.ok(page.includes(liveName), 'searching with the token finds the record created with it');
  await browser('assert', 'contains', ref(page, /heading "回归智能体/), liveName);
  const searched = await task('case.submit', 's3', caseBody('验证按名称搜索智能体', ['1. 返回列表', '2. 搜索新建的名称'], ['1. 回到列表页', '2. 列表显示匹配的智能体']));
  assert.equal(searched.state, 'completed', searched.text);

  // Delete it.
  page = await snap();
  await browser('click', ref(page, /button "删除"/));
  page = await snap();
  await browser('click', ref(page, /button "确认删除"/));
  await browser('assert', 'contains', 'body', '暂无匹配的智能体');
  const removed = await task('case.submit', 's4', caseBody('验证删除智能体成功', ['1. 点击卡片上的删除', '2. 确认删除'], ['1. 弹出删除确认', '2. 智能体从列表消失']));
  assert.equal(removed.data.data_chain?.reason, 'data_deleted', removed.text);

  // The same report key again: it must run, verify everything once, and say the truth.
  const report = await task('report.build', 'r1');
  assert.equal(report.data.status, 'complete', report.text);
  assert.deepEqual(report.data.incomplete_reasons, []);
  assert.deepEqual(report.data.crud.modules, [{ module: '智能体管理', tested: ['新增', '查询', '编辑', '删除'], missing: [] }]);
  assert.equal(report.data.outcome.in_library, 5, `login + four operations were replayed into the library as they were saved: ${report.text}`);
  assert.deepEqual([report.data.outcome.product_bugs, report.data.outcome.needs_fix], [[], []]);
  assert.match(report.text, /\[交付\] 已入用例库 5 条/);
  assert.match(report.text, /用例库:5条/);

  const { excel, markdown, bugs } = report.data.delivery;
  for (const file of [excel, markdown, bugs]) assert.ok(file && existsSync(file), `missing deliverable ${file}`);
  const validation = await execFileAsync(process.execPath, [VALIDATOR, excel, '--expected-cases', '5']);
  assert.equal(JSON.parse(validation.stdout).ok, true, validation.stdout);
  const reportText = readFileSync(markdown, 'utf8');
  assert.match(reportText, /## 增删改查覆盖/);
  assert.match(reportText, /\| 智能体管理 \| 新增、查询、编辑、删除 \| 无 \|/);
  assert.ok(reportText.replaceAll('\\', '').includes(`账号：${MOCK_LOGIN.username}`), `the report names the account the login case signs in with: ${reportText.slice(0, 400)}`);

  const listed = await (await fetch(`${harness.origin}/api/cases`)).text();
  for (const saved of [login, created, edited, searched, removed]) assert.ok(listed.includes(saved.data.case_id), `#/cases should list ${saved.data.case_id}`);
  const sheetText = workbookText(excel);
  assert.ok(sheetText.includes(`已按登录用例 ${login.data.case_id} 登录系统（账号 ${MOCK_LOGIN.username}）`), `cases that need the login say so in their preconditions: ${sheetText.slice(0, 1200)}`);
  assert.ok(!sheetText.includes('待确认：必要前置条件'), 'no delivered case carries a placeholder precondition');

  // The published cases replay again from a cold start: fresh login, fresh record name.
  const rerun = await task('run.start', 'run1', { request: { family: 'replay', headed: false } });
  const runId = rerun.data.run_id ?? rerun.value?.identity?.run_id;
  assert.ok(runId, rerun.text);
  let run = null;
  for (let i = 0; i < 240; i += 1) {
    run = await (await fetch(`${harness.origin}/api/runs/${runId}`)).json();
    if (!['Queued', 'Running'].includes(run.status)) break;
    await delay(1000);
  }
  assert.equal(run.status, 'Pass', `second cold replay should pass: ${JSON.stringify(run).slice(0, 1500)}`);
});

test('a seeded defect ends up in the bug list while the working cases are still published', { skip: liveSkip(), timeout: 600_000 }, async (t) => {
  const { base, browser, task, snap, ref } = await fixture(t, { bugs: ['delete_noop'] });

  await browser('open', `${base}/`);
  let page = await snap();
  await browser('click', ref(page, /button "创建智能体"/));
  page = await snap();
  await browser('fill', ref(page, /textbox "智能体名称"/), '缺陷智能体{{random}}');
  await browser('select', ref(page, /combobox "所属业务域"/), '企业服务域');
  await browser('fill', ref(page, /textbox "智能体功能描述"/), '用于验证删除缺陷');
  await browser('click', ref(page, /button "确定"/));
  page = await snap();
  await browser('assert', 'contains', ref(page, /heading "缺陷智能体/), '缺陷智能体{{random}}');
  await task('case.submit', 's1', caseBody('验证新增智能体成功', ['1. 新建智能体'], ['1. 创建成功'], { no_login: true }));

  await browser('click', ref(page, /link "← 返回智能体列表"/));
  page = await snap();
  await browser('fill', ref(page, /textbox "按智能体名称搜索"/), '缺陷智能体{{random}}');
  page = await snap();
  await browser('click', ref(page, /button "删除"/));
  page = await snap();
  await browser('click', ref(page, /button "确认删除"/));
  const failedAssert = await browser('assert', 'contains', 'body', '暂无匹配的智能体');
  assert.doesNotMatch(failedAssert, /"passed":true/, 'the seeded defect leaves the record in the list');
  const refused = await task('case.submit', 's2', caseBody('验证删除智能体成功', ['1. 搜索并删除新建的智能体'], ['1. 智能体从列表消失'], { no_login: true }));
  assert.equal(refused.state, 'failed', 'a check that did not hold is not saved as a passing case');
  assert.match(refused.text, /bug.{1,8}实际现象/, 'the refusal says how to record a product defect');
  const removed = await task('case.submit', 's3', caseBody('验证删除智能体成功', ['1. 搜索并删除新建的智能体'], ['1. 智能体从列表消失'], { no_login: true, bug: '确认删除后记录仍在列表里' }));
  assert.equal(removed.state, 'completed', `a declared defect is a finding and must be recorded: ${removed.text}`);
  assert.equal(removed.data.verdict?.result, 'bug', removed.text);
  assert.deepEqual(removed.data.published_ids, [], 'a defect never enters the library as a passing case');

  const bounced = await task('report.build', 'r1');
  assert.equal(bounced.data.status, 'coverage_incomplete', bounced.text);
  const report = await task('report.build', 'r1', { reason: '本轮只验证新增与删除' });
  assert.equal(report.data.status, 'complete', report.text);
  assert.equal(report.data.outcome.in_library, 1, report.text);
  assert.deepEqual(report.data.outcome.product_bugs, [removed.data.case_id], 'the delete case is delivered as a product defect');
  assert.deepEqual(report.data.outcome.needs_fix, [], 'a defect is not a case to repair');
  assert.ok(report.data.report.bugs_count >= 1, report.text);
  assert.match(readFileSync(report.data.delivery.bugs, 'utf8'), /验证删除智能体成功/);
  assert.match(readFileSync(report.data.delivery.markdown, 'utf8'), /未测说明：本轮只验证新增与删除/);
});

test('a session interrupted before report.build still gets its saved case into the library, and the next open lists it', { skip: liveSkip(), timeout: 600_000 }, async (t) => {
  const { base, harness, browser, task, snap, ref } = await fixture(t, { idleTtlMs: 3000 });

  await browser('open', `${base}/`);
  let page = await snap();
  await browser('click', ref(page, /button "创建智能体"/));
  page = await snap();
  await browser('fill', ref(page, /textbox "智能体名称"/), '中断智能体{{random}}');
  await browser('select', ref(page, /combobox "所属业务域"/), '企业服务域');
  await browser('fill', ref(page, /textbox "智能体功能描述"/), '用于验证中断后仍入库');
  await browser('click', ref(page, /button "确定"/));
  page = await snap();
  await browser('assert', 'contains', ref(page, /heading "中断智能体/), '中断智能体{{random}}');
  const saved = await task('case.submit', 's1', caseBody('验证新增智能体成功', ['1. 新建智能体'], ['1. 创建成功'], { no_login: true }));
  assert.equal(saved.data.verdict?.result, 'passed', saved.text);
  const library = await (await fetch(`${harness.origin}/api/cases`)).json();
  assert.equal(library.total, 1, 'the saved case is in the case library as soon as it is saved');
  assert.match(JSON.stringify(library), /验证新增智能体成功/);

  // The model stops here and never calls report.build: the browser idles out, the grace period passes, the server writes the report.
  const delivered = join(harness.workspace ?? '', 'autoSkill交付');
  let written = false;
  for (let i = 0; i < 60 && !written; i += 1) {
    await delay(2000);
    written = existsSync(delivered) && readdirSync(delivered, { recursive: true }).some((name) => String(name).endsWith('.md'));
  }
  assert.ok(written, 'an interrupted session still gets its report without report.build');

  // The next attempt opens the same site and is told what is already saved.
  const reopened = await browser('open', `${base}/`);
  assert.match(reopened, /"saved_cases":\["验证新增智能体成功"\]/, reopened.slice(0, 600));
});
