// Real-Chromium run on the portal range, driven through the three host tools as the model drives them.
// The navigation into a sub-platform is saved once as a path case; later cases on that page replay it as their setup,
// restart stays on that page, the host session id passed as `session` keeps the browser, a login-only task is bounced once,
// a whole iframe used as an assertion target is searched inside, and the workbook shows every case with its full steps.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHarness } from '../scripts/dsh-harness.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { MOCK_PORTAL_LOGIN, makePortal } from './fixtures/portal-range.mjs';

function liveSkip() {
  try {
    return browserConfig.agentBrowser() && browserConfig.chrome() ? false : '缺少 agent-browser 或 Chromium';
  } catch (error) {
    return `缺少 agent-browser 或 Chromium：${error.message}`;
  }
}

async function fixture(t, { login = true } = {}) {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  const workspace = mkdtempSync(join(sandboxes, 'dsh-path-'));
  const site = await makePortal(0, '127.0.0.1', { login });
  const harness = await startHarness({ workspace });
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
    const text = await browser('snapshot');
    return JSON.parse(text.split('\n[进度]')[0]).data.snapshot ?? '';
  };
  const ref = (snapshot, pattern) => {
    const line = snapshot.split('\n').find((candidate) => pattern.test(candidate));
    const match = /ref=(e\d+)/.exec(line ?? '');
    assert.ok(match, `snapshot has no element matching ${pattern}:\n${snapshot}`);
    return `@${match[1]}`;
  };
  const signIn = async () => {
    const page = await snap();
    await browser('fill', ref(page, /textbox "账号"/), MOCK_PORTAL_LOGIN.username);
    await browser('fill', ref(page, /textbox "密码"/), MOCK_PORTAL_LOGIN.password);
    await browser('click', ref(page, /button "登录"/));
    await delay(300);
    const checked = await browser('assert', 'contains', 'text=平台货架', '平台货架');
    assert.match(checked, /"passed":true/, `the portal shows after signing in: ${checked}`);
    return task('case.submit', 's0', { title: '账号登录', as_login: true, steps: ['1. 输入账号和密码并登录'], expected: ['1. 进入门户首页'] });
  };
  return { site, harness, base: `http://127.0.0.1:${site.serverPort}`, browser, task, snap, ref, signIn };
}

/** Every cell of the case sheet, row by row. */
function workbookRows(file) {
  const book = loadWorkbook(file);
  try {
    const sheet = book.getSheet('功能测试用例');
    const rows = [];
    for (let r = 1; r <= sheet.max_row; r += 1) {
      const cells = [];
      for (let c = 1; c <= 14; c += 1) cells.push(String(sheet.cell(r, c).value ?? ''));
      rows.push(cells);
    }
    return rows;
  } finally {
    book.close();
  }
}

const caseBody = (title, steps, expected, extra = {}) => ({ module: '智能体平台', title, steps, expected, ...extra });

test('the way into a page is saved once and replayed as the setup of every later case on it; the workbook shows full steps', { skip: liveSkip(), timeout: 600_000 }, async (t) => {
  const { harness, base, browser, task, snap, ref, signIn } = await fixture(t);

  // 1. Sign in once.
  await browser('open', `${base}/`);
  const login = await signIn();
  assert.equal(login.state, 'completed', login.text);
  assert.equal(login.data.verdict?.result, 'passed', login.text);

  // 2. The header menu leads to the sub-platform: clicks only, page check, saved as the path case.
  await delay(1200);
  await browser('click', 'text=智能体');
  await browser('assert', 'contains', 'text=智能体对话页', '智能体对话页');
  const entered = await task('case.submit', 's1', caseBody('进入智能体平台', ['1. 点击头部菜单「智能体」'], ['1. 进入智能体平台对话页']));
  assert.equal(entered.data.verdict?.result, 'passed', entered.text);
  const pathId = entered.data.case_id;
  assert.ok(pathId, entered.text);
  assert.equal(entered.data.path?.case_id, pathId, `a navigation-only case becomes the path of the page it reaches: ${entered.text}`);
  assert.match(entered.data.path.route, /platform\/chat/);

  // 3. A feature on that page: only its own steps are recorded, the path replays first and the case passes.
  const page = await snap();
  await browser('click', ref(page, /button "示例问题"/));
  await browser('assert', 'contains', 'css=.answer', '示例回答');
  const asked = await task('case.submit', 's2', caseBody('验证示例问题回答', ['1. 点击示例问题'], ['1. 显示示例回答']));
  assert.equal(asked.data.verdict?.result, 'passed', asked.text);
  const projectId = asked.value?.identity?.project_id;
  assert.ok(projectId, asked.text);
  assert.equal(asked.data.step_status?.path?.case_id, pathId, 'the status bar names the path in use');
  const detail = await (await fetch(`${harness.origin}/api/projects/${projectId}/cases/${asked.data.case_id}`)).json();
  assert.equal(detail.setup_cases?.[0]?.case_id, pathId, `the path case is the first setup stage: ${JSON.stringify(detail).slice(0, 1500)}`);
  assert.equal(detail.setup_cases[0].title, '进入智能体平台');
  assert.ok(detail.setup_cases[0].steps.length > 0, 'the drawer lists the steps of the path');
  assert.ok(!detail.steps.some((step) => /平台货架|门户首页/.test(step.text)), 'the case itself only keeps the steps on its own page');

  // 4. restart goes back to where this case starts: the sub-platform, not the portal home.
  await browser('restart');
  const restarted = await snap();
  assert.match(restarted, /智能体对话页/, `restart stays on the page under test:\n${restarted}`);
  assert.doesNotMatch(restarted, /平台货架/);

  // 5. The host session id passed as `session` names the current browser, not a closed one.
  const sameBrowser = await harness.call('autoskill_browser', { args: ['snapshot'], session: harness.agent.session.id });
  assert.doesNotMatch(sameBrowser.text, /没有运行中的浏览器/, sameBrowser.text);
  assert.match(sameBrowser.text, /platform\/chat|智能体对话页/);

  // 7. The report: the case on the sub-platform starts with the steps of the path, numbered on.
  const report = await task('report.build', 'r1', { reason: '本轮只验证路径复用' });
  assert.ok(['complete', 'incomplete'].includes(report.data.status), report.text);
  const { excel } = report.data.delivery ?? {};
  assert.ok(excel && existsSync(excel), `missing workbook: ${report.text}`);
  const row = workbookRows(excel).find((cells) => cells.includes('验证示例问题回答'));
  assert.ok(row, 'the workbook has the case');
  const steps = row.find((cell) => /^1\.\s*点击头部菜单/.test(cell));
  assert.ok(steps, `the steps start with the path: ${JSON.stringify(row)}`);
  assert.match(steps, /^1\.\s*点击头部菜单「智能体」\s*\n2\.\s*点击示例问题/, steps);
});

test('a task that only saved the login case is bounced once whatever the reason, then delivered with the reason recorded', { skip: liveSkip(), timeout: 300_000 }, async (t) => {
  const { base, browser, task, signIn } = await fixture(t);
  await browser('open', `${base}/`);
  const login = await signIn();
  assert.equal(login.data.verdict?.result, 'passed', login.text);

  // 6. Only the login case: the first report.build is refused even with a reason, the second goes through.
  const first = await task('report.build', 'z1', { reason: '只要登录' });
  assert.equal(first.data.status, 'no_business_cases', first.text);
  const second = await task('report.build', 'z2', { reason: '只要登录' });
  assert.notEqual(second.data.status, 'no_business_cases', second.text);
  assert.ok((second.data.incomplete_reasons ?? []).some((line) => /^no_business_cases/.test(line)), second.text);
});

test('a whole iframe used as the target of a contains check is searched inside, and the saved case replays', { skip: liveSkip(), timeout: 300_000 }, async (t) => {
  const { base, browser, task, snap, ref } = await fixture(t, { login: false });
  const created = await (await fetch(`${base}/api/agents`, { method: 'POST', body: JSON.stringify({ name: '内嵌配置智能体', description: 'mock' }) })).json();
  await browser('open', `${base}/platform/config?appId=${created.id}`);
  await delay(500);
  const page = await snap();
  const frame = ref(page, /iframe/i);
  const checked = await browser('assert', 'contains', frame, '内嵌配置智能体');
  assert.match(checked, /"passed":true/, checked);
  assert.match(checked, /是整块 iframe，已改为在其中查找文字「内嵌配置智能体」/, checked);
  const saved = await task('case.submit', 'f1', caseBody('验证配置页显示智能体名称', ['1. 打开配置页'], ['1. 显示智能体名称'], { no_login: true }));
  assert.equal(saved.data.verdict?.result, 'passed', saved.text);
});
