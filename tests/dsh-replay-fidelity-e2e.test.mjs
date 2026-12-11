// Real-Chromium run on a portal-shaped range, driven through the three host tools as the model drives them.
// What is recorded must replay: a menu that renders late beside a namesake tab, a page that lives in an iframe, a toast
// that is gone before the check, a name the list cuts short, and a check that only holds on the data of the live session.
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
import { makePortal } from './fixtures/portal-range.mjs';

const execFileAsync = promisify(execFile);
const VALIDATOR = resolve('skills/autoskill/references/test-cases/scripts/validate-test-cases.mjs');

function liveSkip() {
  try {
    return browserConfig.agentBrowser() && browserConfig.chrome() ? false : '缺少 agent-browser 或 Chromium';
  } catch (error) {
    return `缺少 agent-browser 或 Chromium：${error.message}`;
  }
}

async function fixture(t) {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  const workspace = mkdtempSync(join(sandboxes, 'dsh-fidelity-'));
  const site = await makePortal();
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
  /** The steps recorded so far for the case in progress. */
  const recorded = () => {
    const folder = join(workspace, '.local', 'browser-drafts');
    return readdirSync(folder).flatMap((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')).steps ?? []);
  };
  return { site, harness, base: `http://127.0.0.1:${site.serverPort}`, browser, task, snap, ref, recorded };
}

const caseBody = (title, steps, expected) => ({ module: '智能体', title, steps, expected, no_login: true });

/** Every saved case is replayed on the spot: it must come back published, with the one-line verdict the model reads. */
function assertInLibrary(saved, label) {
  assert.equal(saved.state, 'completed', `${label}: ${saved.text}`);
  assert.equal(saved.data.verdict?.result, 'passed', `${label}: ${saved.text}`);
  assert.deepEqual(saved.data.published_ids, [saved.data.case_id], `${label}: ${saved.text}`);
  assert.match(saved.text, /\[回放\] 已回放通过并入用例库/);
  assert.match(saved.text, /\[未完成门禁\] 已保存的 \d+ 条还没出报告/);
  assert.equal(saved.data.runs, undefined, 'the model gets the outcome, not the run records');
}

test('what the model records on a portal with an iframe, a short-lived toast and cut-short names is in the library when saved and replays again', { skip: liveSkip(), timeout: 900_000 }, async (t) => {
  const { site, harness, base, browser, task, snap, ref, recorded } = await fixture(t);

  // --- create: late header menu beside a namesake tab, dialog beside a hidden namesake button, save inside an iframe, toast gone before the check
  await browser('open', `${base}/`);
  await delay(1200);
  await browser('click', 'text=智能体');
  await browser('click', 'text=项目开发');
  let page = await snap();
  await browser('click', ref(page, /button "创建智能体"/));
  page = await snap();
  const typed = await browser('fill', ref(page, /textbox "智能体名称/), '大瓦特-自动新增{{random}}');
  const liveName = /大瓦特-自动新增[0-9a-f]{6}/.exec(typed)?.[0];
  assert.ok(liveName, `fill echoes the value it typed: ${typed}`);
  await browser('fill', ref(page, /textbox "智能体功能描述/), '自动化新增智能体测试描述');
  await browser('click', 'text=确定');
  page = await snap();
  const saved = await browser('click', ref(page, /button "保存草稿"/));
  assert.match(saved, /"messages":\["保存成功"\]/, 'a toast inside the iframe reaches the model');
  await delay(1800);
  const toastCheck = await browser('assert', 'contains', 'text=保存成功', '保存成功');
  assert.match(toastCheck, /"passed":true/, `a toast that has vanished is judged by what the action showed: ${toastCheck}`);

  const createSteps = recorded();
  const located = createSteps.flatMap((step) => step.locators ?? []).filter((loc) => !(loc.by === 'css' && loc.value === 'body'));
  assert.ok(located.length > 0 && located.every((loc) => loc.by === 'xpath'), `only XPath locators are recorded: ${JSON.stringify(located)}`);
  assert.match(createSteps[0].locators[0].value, /@id='menus'/, 'the header menu item is told apart from the shelf tab of the same name');
  const inFrameIndex = createSteps.findIndex((step) => JSON.stringify(step.locators).includes('保存草稿'));
  const inFrame = inFrameIndex >= 0 ? createSteps[inFrameIndex] : null;
  const hasFrameContext = inFrame?.context?.[0]?.kind === 'frame';
  const hasFrameEnter = inFrameIndex > 0 && createSteps.slice(0, inFrameIndex).some((step) => step.action === 'frame_enter');
  assert.ok(hasFrameContext || hasFrameEnter, `a control inside the iframe is scoped by frame_enter or frame context: ${JSON.stringify(createSteps)}`);
  assertInLibrary(await task('case.submit', 's1', caseBody('验证新增智能体并保存草稿', ['1. 点击创建智能体', '2. 填写名称和描述后确定', '3. 在配置页点击保存草稿'], ['1. 提示保存成功'])), 'create');

  // --- query: a text target inside the iframe; a check that does not hold cannot be saved as a passing case
  const back = await browser('click', 'text=返回');
  assert.match(back, /"clicked"/, `a text target inside the iframe is clicked with the real mouse: ${back}`);
  page = await snap();
  await browser('fill', ref(page, /textbox "输入智能体名称"/), liveName);
  const wrong = await browser('assert', 'contains', 'text=共 1 条', '共 99 条');
  assert.match(wrong, /"passed":false/);
  assert.match(wrong, /断言没通过/, 'the progress line no longer tells the model to save a failed check');
  const refused = await task('case.submit', 's2a', caseBody('验证按名称查询智能体', ['1. 返回列表', '2. 输入名称搜索'], ['1. 显示共 1 条']));
  assert.equal(refused.state, 'failed', refused.text);
  assert.match(refused.text, /断言没通过，不能当作通过的用例保存/);
  await browser('assert', 'contains', 'text=共 1 条', '共 1 条');
  assertInLibrary(await task('case.submit', 's2', caseBody('验证按名称查询智能体', ['1. 返回列表', '2. 输入名称搜索'], ['1. 显示共 1 条'])), 'query');

  // --- a check that only holds on the live data: the replay says so, the case is not saved, the model fixes the check once
  page = await snap();
  const cleared = await browser('fill', ref(page, /textbox "输入智能体名称"/), '');
  // The page counts the records it loaded; the replays that ran since then have added more on the server.
  const liveTotal = [...cleared.matchAll(/共 \d+ 条/g)].at(-1)?.[0];
  assert.ok(liveTotal && site.agents.length >= 1, `clearing the search shows the total: ${cleared}`);
  await browser('assert', 'contains', `text=${liveTotal}`, liveTotal);
  const redo = await task('case.submit', 's3a', caseBody('验证清空搜索后显示全部', ['1. 清空搜索框'], ['1. 列表显示全部智能体']));
  assert.equal(redo.data.verdict?.result, 'redo', redo.text);
  assert.match(redo.text, /\[回放\] 这条还没保存：重新回放时断言没通过/);
  assert.deepEqual(redo.data.published_ids, []);
  assert.ok(recorded().length >= 2, 'the steps of the case are kept so the model only has to fix the check');
  const candidatesAfterRedo = await (await fetch(`${harness.origin}/api/cases?include_candidates=1`)).json();
  assert.deepEqual((candidatesAfterRedo.candidates ?? []).map((item) => item.title), [], 'the withdrawn attempt is not left behind as a failed case');
  await browser('assert', 'contains', 'css=.total', '共');
  assertInLibrary(await task('case.submit', 's3', caseBody('验证清空搜索后显示全部', ['1. 清空搜索框'], ['1. 列表显示全部智能体'])), 'total');

  // --- edit: the list shows the name cut short; the recorded target must find this run's record on replay
  const shown = `${liveName.slice(0, 12)}...`;
  await browser('click', `text=${shown}`);
  assert.match(JSON.stringify(recorded()), /\{\{random_head:4\}\}\.\.\./, 'a name the page cuts short is recorded as the start of the generated value');
  page = await snap();
  await browser('fill', ref(page, /textbox "\*功能简介"/), '已编辑描述{{random}}');
  await browser('click', ref(page, /button "保存草稿"/));
  await browser('assert', 'contains', 'text=保存成功', '保存成功');
  assertInLibrary(await task('case.submit', 's4', caseBody('验证编辑智能体功能简介', ['1. 进入配置页', '2. 修改功能简介并保存草稿'], ['1. 提示保存成功'])), 'edit');

  // --- delete: a button with no name that only shows on hover, a confirm beside a hidden namesake
  page = await snap();
  await browser('click', ref(page, /button "返回"/));
  const hovered = await browser('hover', `text=${shown}`);
  const removeRef = /button \[ref=(e\d+)\]/.exec(hovered)?.[1] ?? /button \[ref=(e\d+)\]/.exec(await snap())?.[1];
  assert.ok(removeRef, `hovering the card reveals its delete button: ${hovered}`);
  await browser('click', `@${removeRef}`);
  await browser('click', 'text=确定');
  await browser('assert', 'contains', 'text=删除成功', '删除成功');
  const removed = await task('case.submit', 's5', caseBody('验证删除智能体', ['1. 悬停卡片点击删除', '2. 确认'], ['1. 提示删除成功']));
  assertInLibrary(removed, 'delete');
  assert.equal(removed.data.data_chain?.reason, 'data_deleted', removed.text);

  // --- report: nothing left to verify, the numbers the model must repeat, three files
  const report = await task('report.build', 'r1');
  assert.equal(report.data.status, 'complete', report.text);
  assert.deepEqual(report.data.crud.modules, [{ module: '智能体', tested: ['新增', '查询', '编辑', '删除'], missing: [] }]);
  assert.deepEqual({ ...report.data.outcome, message: undefined }, { in_library: 5, product_bugs: [], needs_fix: [], message: undefined });
  assert.match(report.text, /\[交付\] 已入用例库 5 条（可重复回放）；产品缺陷 0 条；没通过回放的用例 0 条/);
  const { excel, markdown, bugs } = report.data.delivery;
  for (const file of [excel, markdown, bugs]) assert.ok(file && existsSync(file), `missing deliverable ${file}`);
  const validation = await execFileAsync(process.execPath, [VALIDATOR, excel, '--expected-cases', '5']);
  assert.equal(JSON.parse(validation.stdout).ok, true, validation.stdout);

  // --- the library replays again from a cold start, with a new record name and new record ids
  const rerun = await task('run.start', 'run1', { request: { family: 'replay', headed: false } });
  const runId = rerun.data.run_id ?? rerun.value?.identity?.run_id;
  assert.ok(runId, rerun.text);
  let run = null;
  for (let i = 0; i < 300; i += 1) {
    run = await (await fetch(`${harness.origin}/api/runs/${runId}`)).json();
    if (!['Queued', 'Running'].includes(run.status)) break;
    await delay(1000);
  }
  assert.equal(run.status, 'Pass', `second cold replay should pass: ${JSON.stringify(run).slice(0, 1500)}`);
});
