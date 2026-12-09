// Real-Chromium check of what the model sees and can hit on a component-library page, through the same three host tools:
// the whole page as text, what each action changed, dialog controls that are covered or duplicated behind the dialog,
// no hard stop on unsaved steps, and a recorded create that still replays.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHarness } from '../scripts/dsh-harness.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';

function liveSkip() {
  try {
    return browserConfig.agentBrowser() && browserConfig.chrome() ? false : '缺少 agent-browser 或 Chromium';
  } catch (error) {
    return `缺少 agent-browser 或 Chromium：${error.message}`;
  }
}

// The shapes that tripped the model on a real Element Plus page: the dialog is appended at the end of <body>, the select's
// input lies under its own placeholder, the same select class exists in the page header behind the dialog, a failed
// submit leaves the dialog open with a validation text, and success shows a toast that is gone within a second.
const PAGE = String.raw`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Mock 平台</title><style>
body{margin:0;font:14px sans-serif}
header.bar{height:48px;display:flex;align-items:center;gap:12px;padding:0 16px}
.el-select{position:relative;display:inline-block;width:240px}
.el-select__wrapper{position:relative;height:32px;border:1px solid #999;cursor:pointer}
.el-select__wrapper input{position:absolute;inset:0;width:100%;border:0;padding:0}
.el-select__placeholder{position:absolute;inset:0;line-height:32px;padding-left:8px;background:#fff}
.el-overlay{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:2000}
.el-overlay-dialog{position:fixed;inset:0;overflow:auto}
.el-dialog{width:520px;margin:60px auto;background:#fff;padding:16px}
.el-form-item{margin:12px 0}.el-form-item.is-required label::after{content:" *";color:red}
.el-select-dropdown{position:fixed;left:40%;top:260px;z-index:3000;background:#fff;border:1px solid #999}
.el-select-dropdown div{padding:6px 16px;cursor:pointer}
.el-message{position:fixed;top:20px;left:45%;z-index:4000;background:#efe;padding:8px 16px}
</style></head><body>
<header class="bar"><h1>智能体</h1>
<div class="el-select" id="filter"><div class="el-select__wrapper"><input role="combobox" aria-label="业务域筛选" readonly><span class="el-select__placeholder">全部业务域</span></div></div>
<button id="create">创建智能体</button><button id="ping">刷新</button><span id="total"></span><span id="pings">已刷新 0 次</span></header>
<ul id="list"></ul>
<script>
const list = document.getElementById('list');
const names = Array.from({ length: 150 }, (_, i) => '存量智能体' + String(i).padStart(3, '0'));
const draw = () => { list.replaceChildren(...names.map((name) => { const li = document.createElement('li'); const b = document.createElement('button'); b.textContent = '去配置'; li.append(name + ' ', b); return li; })); document.getElementById('total').textContent = '共 ' + names.length + ' 条'; };
draw();
let pings = 0;
document.getElementById('ping').onclick = () => { pings += 1; document.getElementById('pings').textContent = '已刷新 ' + pings + ' 次'; };
document.querySelector('#filter .el-select__wrapper').onclick = () => { document.body.dataset.filterOpened = '1'; };
const dropdown = (select) => {
  document.querySelector('.el-select-dropdown')?.remove();
  const box = document.createElement('div'); box.className = 'el-select-dropdown'; box.setAttribute('role', 'listbox');
  for (const label of ['科技创新域', '企业服务域']) { const item = document.createElement('div'); item.setAttribute('role', 'option'); item.textContent = label;
    item.onclick = () => { select.querySelector('.el-select__placeholder').textContent = label; select.dataset.value = label; box.remove(); }; box.append(item); }
  document.body.append(box);
};
document.getElementById('create').onclick = () => {
  const overlay = document.createElement('div'); overlay.className = 'el-overlay';
  overlay.innerHTML = '<div class="el-overlay-dialog" role="dialog" aria-modal="true" aria-label="创建智能体"><div class="el-dialog">'
    + '<header class="el-dialog__header"><span class="el-dialog__title" role="heading" aria-level="2">创建智能体</span></header><form class="el-form">'
    + '<div class="el-form-item is-required"><label for="f-name">智能体名称</label><input id="f-name" placeholder="给智能体起一个独一无二的名称"><div class="el-form-item__error" id="e-name"></div></div>'
    + '<div class="el-form-item is-required"><label id="l-domain">智能体所属业务域</label><div class="el-select" id="domain"><div class="el-select__wrapper">'
    + '<input role="combobox" aria-labelledby="l-domain" readonly><span class="el-select__placeholder">请选择对应业务域的智能体标签</span></div></div><div class="el-form-item__error" id="e-domain"></div></div>'
    + '</form><footer><button type="button" id="cancel">取消</button><button type="button" id="ok">确定</button></footer></div></div>';
  document.body.append(overlay);
  const select = overlay.querySelector('#domain');
  select.querySelector('.el-select__wrapper').onclick = () => dropdown(select);
  overlay.querySelector('#cancel').onclick = () => overlay.remove();
  overlay.querySelector('#ok').onclick = () => {
    const name = overlay.querySelector('#f-name').value.trim();
    overlay.querySelector('#e-name').textContent = name ? '' : '请输入智能体名称';
    overlay.querySelector('#e-domain').textContent = select.dataset.value ? '' : '请选择业务域';
    if (!name || !select.dataset.value) return;
    setTimeout(() => { overlay.remove(); names.unshift(name); draw();
      const toast = document.createElement('div'); toast.className = 'el-message'; toast.textContent = '创建成功'; document.body.append(toast); setTimeout(() => toast.remove(), 800); }, 150);
  };
};
</script></body></html>`;

const view = (text) => {
  assert.ok(text.startsWith('{'), text);
  return JSON.parse(text.split('\n[进度]')[0]).data;
};

test('a component-library page: whole-page text, per-action changes, dialog controls, no hard stop, replayable result', { skip: liveSkip(), timeout: 600_000 }, async (t) => {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  const workspace = mkdtempSync(join(sandboxes, 'dsh-page-view-'));
  const site = createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(PAGE); });
  await new Promise((done) => site.listen(0, '127.0.0.1', done));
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
    return { text: result.text, data: result.value?.data ?? {}, state: result.value?.request_state };
  };
  const refIn = (lines, pattern) => {
    const match = /ref=(e\d+)/.exec([lines].flat().join('\n').split('\n').find((line) => pattern.test(line)) ?? '');
    assert.ok(match, `no element matching ${pattern} in:\n${[lines].flat().join('\n')}`);
    return `@${match[1]}`;
  };
  const saved = await fetch(harness.origin + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dsh_compaction: { enabled: true, tier: '128k' } }) });
  assert.equal(saved.status, 200);

  await browser('open', `http://127.0.0.1:${site.address().port}/`);

  // The whole page as text, not only what can be clicked; a page over the budget keeps head and tail and says what is missing.
  const firstText = await browser('snapshot');
  const first = view(firstText).snapshot;
  assert.ok(firstText.length < 8192 + 900, `page view is ${firstText.length} chars`);
  assert.match(first, /StaticText "共 150 条"/, 'plain text is part of the view');
  assert.match(first, /存量智能体000/);
  assert.match(first, /存量智能体149/, 'the tail of the page survives');
  assert.match(first, /中间省略 \d+ 行.*"-s"/);
  assert.equal(view(await browser('snapshot')).unchanged, true, 'an unchanged page is not sent twice');
  assert.match(view(await browser('snapshot', '--full')).snapshot, /存量智能体000/);

  // A partial text still finds the only element that contains it; the action answers with what it changed.
  const opened = view(await browser('click', 'text=创建智能'));
  assert.ok(Array.isArray(opened.changes), JSON.stringify(opened));
  const dialog = opened.changes.join('\n');
  assert.match(dialog, /\+ dialog "创建智能体"/);
  assert.match(dialog, /\+ textbox "智能体名称 \*" \[ref=e\d+\]/, 'new controls come with refs that can be used right away');
  assert.match(dialog, /\+ combobox "智能体所属业务域 \*"/);

  // With the dialog open the page view still shows the dialog, although it is last in the DOM and the page is over budget.
  const withDialog = view(await browser('snapshot')).snapshot;
  assert.match(withDialog, /中间省略/);
  assert.match(withDialog, /combobox "智能体所属业务域 \*"/);
  assert.match(view(await browser('snapshot', '-i', '-s', 'dialog')).snapshot, /button "确定"/, '"dialog" names the open dialog even without a <dialog> element');

  // Submitting an empty form: the dialog stays and the result says why.
  const refused = view(await browser('click', refIn(dialog, /button "确定"/)));
  assert.match(JSON.stringify(refused.changes), /请输入智能体名称/);
  assert.match(JSON.stringify(refused.changes), /请选择业务域/);

  // The name copied from the snapshot carries the required mark the label text does not have.
  assert.doesNotMatch(await browser('click', 'text=智能体名称 *'), /找不到/);
  const typed = view(await browser('fill', refIn(dialog, /textbox "智能体名称/), '盲测{{random}}'));
  assert.match(typed.value, /^盲测[0-9a-f]+$/, 'the expanded value is echoed');

  // The select's input lies under its own placeholder: one click on the ref opens it, and the options come back with refs.
  const options = view(await browser('click', refIn(dialog, /combobox "智能体所属业务域/)));
  assert.match(JSON.stringify(options.changes), /option \\"科技创新域\\" \[ref=e\d+\]/, JSON.stringify(options));
  await browser('click', refIn(options.changes, /option "科技创新域"/));
  // The same class exists in the page header behind the dialog: the bare selector must hit the one in the dialog.
  const reopened = view(await browser('click', 'css=.el-select__wrapper'));
  assert.match(JSON.stringify(reopened.changes), /option \\"企业服务域\\"/, JSON.stringify(reopened));
  assert.match(await browser('eval', 'document.body.dataset.filterOpened || "untouched"'), /untouched/);
  await browser('click', refIn(reopened.changes, /option "企业服务域"/));
  // Something really behind the dialog is refused with the reason.
  assert.match(await browser('click', 'css=#ping'), /在弹窗「创建智能体」后面/);

  // Success: the dialog goes, the list gains the record, and the short-lived toast is not lost.
  const done = view(await browser('click', refIn(dialog, /button "确定"/)));
  const after = JSON.stringify(done.changes);
  assert.match(after, /盲测[0-9a-f]+/, after);
  assert.match(after, /- dialog \\"创建智能体\\"|- heading \\"创建智能体\\"/, after);
  const followUp = await browser('assert', 'contains', 'css=#list li', '盲测{{random}}');
  assert.match(followUp, /"passed":true/);
  assert.match(JSON.stringify(done.messages ?? []) + followUp + await browser('snapshot'), /创建成功/, 'the toast reaches the model after it has vanished');

  const created = await task('case.submit', 's1', { no_login: true, module: '智能体', title: '验证新增智能体成功', steps: ['1. 点击创建智能体', '2. 填写名称并选择业务域', '3. 点击确定'], expected: ['1. 弹出创建弹窗', '2. 可填写', '3. 列表出现新智能体'] });
  assert.equal(created.state, 'completed', created.text);
  assert.doesNotMatch(created.text, /草稿/);
  assert.match(created.text, /不要结束/);

  // Twenty unsaved steps: none is refused; from the twelfth on the progress line says how to get out.
  let last = '';
  for (let step = 0; step < 20; step += 1) {
    last = await browser('click', 'css=#ping');
    assert.doesNotMatch(last, /^Error/, `step ${step + 1} was refused: ${last}`);
    if (step === 3) assert.match(last, /\[进度\] 已保存 1 条 \| 本条已操作 4 步$/);
  }
  assert.match(last, /已刷新 20 次/);
  assert.match(last, /本条已操作 20 步还没保存.*\["restart"\]/);
  const progress = last.split('\n[进度]')[1];
  assert.ok(progress.length < 120, `progress line is ${progress.length} chars`);

  // restart drops the unsaved steps and reloads the page the case started on.
  const restarted = await browser('restart');
  assert.match(restarted, /"restarted":true/);
  assert.doesNotMatch(restarted, /本条已操作/);
  assert.match(view(await browser('snapshot')).snapshot, /已刷新 0 次/);

  // The create case, recorded through the covered select and the duplicate selector, replays cold and is published.
  const early = await task('report.build', 'r1');
  assert.equal(early.data.status, 'coverage_incomplete', early.text);
  const report = await task('report.build', 'r2', { reason: '本页只验证新增' });
  assert.equal(report.data.outcome?.in_library, 1, report.text);
});

// A page that guards unsaved edits with the browser's own "leave site?" question, plus a confirm and an alert.
const GUARDED = String.raw`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>配置</title></head><body>
<button id="back">返回</button><h1>智能体配置</h1><label>开场白 <input id="intro"></label><span id="state">未修改</span>
<button id="del">删除</button><span id="del-state">未删除</span><button id="hello">提示</button>
<script>
let dirty = false;
document.getElementById('intro').addEventListener('input', () => { dirty = true; document.getElementById('state').textContent = '有未保存的修改'; });
window.addEventListener('beforeunload', (event) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
document.getElementById('del').onclick = () => { document.getElementById('del-state').textContent = confirm('确定删除该智能体吗？') ? '已删除' : '已取消删除'; };
document.getElementById('hello').onclick = () => { alert('操作完成'); document.getElementById('del-state').textContent = '提示已关'; };
document.getElementById('back').onclick = () => { location.href = '/list'; };
</script></body></html>`;
const LISTING = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>列表</title></head><body><h1>智能体列表</h1></body></html>';

test('native browser dialogs: "leave site?" and alerts are answered and reported, a confirm is handed to the model', { skip: liveSkip(), timeout: 300_000 }, async (t) => {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  const workspace = mkdtempSync(join(sandboxes, 'dsh-native-dialog-'));
  const site = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(request.url.startsWith('/list') ? LISTING : GUARDED);
  });
  await new Promise((done) => site.listen(0, '127.0.0.1', done));
  const harness = await startHarness({ workspace });
  t.after(async () => {
    await harness.close();
    site.closeAllConnections();
    await new Promise((done) => site.close(done));
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const base = `http://127.0.0.1:${site.address().port}`;
  const timed = async (...args) => {
    const started = Date.now();
    const text = (await harness.call('autoskill_browser', { args })).text;
    // A dialog left open used to hold each call for 30 s and end with a blank tab.
    assert.ok(Date.now() - started < 15_000, `${JSON.stringify(args)} took ${Date.now() - started} ms: ${text}`);
    return text;
  };

  await timed('open', `${base}/config`);
  await timed('snapshot');
  await timed('fill', 'css=#intro', '你好');
  // The click that leaves a page with unsaved edits: the question is answered and the model lands on the next page.
  const left = view(await timed('click', 'text=返回'));
  assert.match(JSON.stringify(left.messages), /离开此网站.*已自动选择离开/, JSON.stringify(left));
  assert.match(left.url, /\/list$/);
  assert.match(view(await timed('snapshot')).snapshot, /智能体列表/);

  // A confirm is a real choice: the result names it, everything else is refused with the same instruction until it is answered.
  await timed('open', `${base}/config`);
  const asked = view(await timed('click', 'css=#del'));
  assert.match(asked.dialog, /确定删除该智能体吗？.*\["dialog","accept"\].*\["dialog","dismiss"\]/, JSON.stringify(asked));
  assert.match(await timed('snapshot'), /^Error: .*\["dialog","accept"\]/);
  assert.match(JSON.stringify(view(await timed('dialog', 'dismiss')).changes ?? ''), /已取消删除|新页面/);
  await timed('click', 'css=#del');
  assert.match(JSON.stringify(view(await timed('dialog', 'accept')).changes), /已删除/);
  // Replay must know the answer before the action that raises the dialog, so the answer is recorded ahead of its click.
  const recorded = view(await timed('draft', 'show')).actions.map((step) => step.action + (step.response ? `:${step.response}` : ''));
  assert.match(recorded.join(','), /dialog:dismiss,click,dialog:accept,click$/, recorded.join(','));

  // An alert has one button: it is pressed, its text reaches the model, and the page change behind it is reported.
  const told = view(await timed('click', 'css=#hello'));
  assert.match(JSON.stringify(told.messages), /浏览器提示框「操作完成」已自动点确定/, JSON.stringify(told));
  assert.match(JSON.stringify(told.changes), /提示已关/);

  // Navigating away and restarting from a page with unsaved edits do not hang on the same question.
  await timed('fill', 'css=#intro', '再改');
  assert.match(await timed('open', `${base}/list`), /"title":"列表".*已自动选择离开/);
  await timed('open', `${base}/config`);
  await timed('fill', 'css=#intro', '三改');
  assert.match(await timed('restart'), /"restarted":true/);
  assert.match(await timed('dialog', 'accept'), /现在没有浏览器确认框/);
});
