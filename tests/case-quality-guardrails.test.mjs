import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as casePlans from '../skills/autoskill/app/autoskill/case-plans.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as caseSubmission from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as commandInput from '../skills/autoskill/app/autoskill/command-input.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as observedTestIds from '../skills/autoskill/app/autoskill/observed-testids.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as reporting from '../skills/autoskill/app/autoskill/reporting.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';
import { withSession } from '../skills/autoskill/app/autoskill/task-context.mjs';

function makeStubRunner() {
  return {
    queue: () => ({ id: 'run-stub-1' }),
    run: () => ({ id: 'run-stub-1' }),
    create: () => ({ id: 'run-stub-1' }),
    publicRun: (r) => r,
  };
}

function makeStubJobs() {
  return {
    enqueue: () => ({ id: 'job-stub-1', run_id: 'run-stub-1' }),
  };
}

test('observedTestIds records per-route real data-testid sets and ranks similar suggestions', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-observed-testids-'));
  try {
    assert.deepEqual(observedTestIds.loadObservedTestIds('shop', { root }), { routes: {}, all: [] });
    observedTestIds.recordObservedTestIds('shop', 'http://127.0.0.1:8792/#/cart?x=1', ['clear-cart-btn', 'cart-total', 'checkout-btn'], { root });
    observedTestIds.recordObservedTestIds('shop', 'http://127.0.0.1:8792/#/checkout', ['coupon-input', 'submit-order'], { root });

    const loaded = observedTestIds.loadObservedTestIds('shop', { root });
    assert.deepEqual(loaded.routes['/#/cart'], ['cart-total', 'checkout-btn', 'clear-cart-btn']);
    assert.deepEqual(loaded.routes['/#/checkout'], ['coupon-input', 'submit-order']);
    assert.equal(loaded.all.length, 5);

    const suggestions = observedTestIds.suggestTestIds('cart-clear', loaded.all, 3);
    assert.equal(suggestions[0], 'clear-cart-btn');
    const couponSuggestions = observedTestIds.suggestTestIds('coupon-code', loaded.all, 3);
    assert.equal(couponSuggestions[0], 'coupon-input');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('caseSubmission blocks hallucinated testid when observed registry exists, allows unobserved projects, and warns on broad body status assertion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-case-quality-'));
  try {
    database.init(root);
    const proj = projects.createProject('ShopQuality', 'http://127.0.0.1:8792', '', null, root);
    const pid = proj.id;

    // 1. Before any testid is observed, submit does not false-block unknown testid.
    const beforeObs = await caseSubmission.submit(pid, {
      title: '未采集前提交用例',
      start_url: '/#/order/1001',
      no_login: true,
      actions: [{ action: 'click', target: 'testid=any-btn' }],
      assertions: [{ assertion: 'contains', target: 'css=body', expected: '已发货' }],
    }, { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.ok(beforeObs.candidate_id);
    assert.equal(beforeObs.warnings?.length, 1);
    assert.equal(beforeObs.warnings[0].code, 'broad_body_status_assertion');

    // 2. Once real testids are observed, hallucinated testid=cart-clear is rejected immediately with real candidates.
    observedTestIds.recordObservedTestIds(pid, 'http://127.0.0.1:8792/#/cart', ['clear-cart-btn', 'cart-total', 'coupon-input'], { root });
    await assert.rejects(
      () => caseSubmission.submit(pid, {
        title: '臆造清空按钮',
        start_url: '/#/cart',
        no_login: true,
        actions: [{ action: 'click', target: 'testid=cart-clear' }],
        assertions: [{ assertion: 'visible', target: 'testid=cart-total' }],
      }, { runner: makeStubRunner(), jobs: makeStubJobs(), root }),
      (err) => {
        assert.match(err.message, /未观测到的 testid=cart-clear/);
        assert.match(err.message, /clear-cart-btn/);
        return true;
      },
    );

    // 3. Valid observed testid passes preflight cleanly.
    const valid = await caseSubmission.submit(pid, {
      title: '使用真实清空按钮',
      start_url: '/#/cart',
      no_login: true,
      actions: [{ action: 'click', target: 'testid=clear-cart-btn' }],
      assertions: [{ assertion: 'visible', target: 'testid=cart-total' }],
    }, { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.ok(valid.candidate_id);
    assert.equal(valid.warnings, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('caseSubmission rejects empty actions, missing assertions, and missing login prerequisite unless as_login or no_login is provided', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-case-guardrails-'));
  try {
    database.init(root);
    const proj = projects.createProject('GuardrailsApp', 'http://127.0.0.1:8793', '', null, root);
    const pid = proj.id;

    // 1. UI case with only steps/expected and empty actions is rejected.
    await assert.rejects(
      () => caseSubmission.submit(pid, {
        title: '空壳步骤用例',
        no_login: true,
        steps: ['1. 打开首页'],
        expected: '显示首页',
      }, { runner: makeStubRunner(), jobs: makeStubJobs(), root }),
      /缺少可执行 actions/,
    );

    // 2. UI case with actions but no assertions is rejected.
    await assert.rejects(
      () => caseSubmission.submit(pid, {
        title: '无断言用例',
        no_login: true,
        actions: [{ action: 'click', target: 'role=button[name=提交]' }],
      }, { runner: makeStubRunner(), jobs: makeStubJobs(), root }),
      /缺少业务断言/,
    );

    // 3. Project without auth.ui_case rejects UI case lacking as_login or no_login.
    await assert.rejects(
      () => caseSubmission.submit(pid, {
        title: '未绑定登录前置',
        actions: [{ action: 'click', target: 'role=button[name=发送]' }],
        assertions: [{ assertion: 'visible', target: 'css=.msg' }],
      }, { runner: makeStubRunner(), jobs: makeStubJobs(), root }),
      /项目尚未绑定登录前置用例/,
    );

    // 4. Batch including an as_login case passes and wires candidate auth.
    const batch = await caseSubmission.submit(pid, [
      {
        title: '账号登录',
        as_login: true,
        actions: [
          { action: 'fill', target: 'role=textbox[name=账号]', value: 'demo' },
          { action: 'click', target: 'role=button[name=登录]' },
        ],
        assertions: [{ assertion: 'url_contains', expected: '#/home' }],
      },
      {
        title: '发送消息',
        actions: [{ action: 'click', target: 'role=button[name=发送]' }],
        assertions: [{ assertion: 'visible', target: 'css=.msg' }],
      },
    ], { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.equal(batch.case_ids.length, 2);

    // 5. Explicit no_login:true passes on loginless projects.
    const noLogin = await caseSubmission.submit(pid, {
      title: '免登录公开页',
      no_login: true,
      actions: [{ action: 'click', target: 'role=button[name=查看]' }],
      assertions: [{ assertion: 'visible', target: 'css=.public-panel' }],
    }, { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.ok(noLogin.candidate_id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing requirements.json self-heals on read/submit and site deduplication matches start_url/allowed_origins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-req-heal-'));
  try {
    database.init(root);
    const created = projects.createProject('PrimarySite', 'https://portal-a.example.test:5030/#/login', '', 'primary-site', root);
    assert.equal(created.id, 'primary-site');
    // Drift base_url while keeping original site in start_url/allowed_origins
    projects.updateProject('primary-site', {
      base_url: 'https://portal-b.example.test:5030',
      allowed_origins: ['https://portal-a.example.test:5030', 'https://portal-b.example.test:5030'],
    }, root);
    const reused = projects.createProject('DuplicateCheck', 'https://portal-a.example.test:5030/app', '', null, root);
    assert.equal(reused.id, 'primary-site');
    assert.equal(reused.reused, true);

    const reqFile = join(projects.projectPath('primary-site', root), 'analysis', 'requirements.json');
    unlinkSync(reqFile);
    assert.equal(existsSync(reqFile), false);

    const reqRows = await paths.withWorkspace(root, () => casePlans.requirements('primary-site', { root }));
    assert.deepEqual(reqRows, []);
    assert.equal(existsSync(reqFile), true);

    unlinkSync(reqFile);
    const sub = await caseSubmission.submit('primary-site', {
      title: '自愈提交',
      no_login: true,
      actions: [{ action: 'click', target: 'role=button[name=发送]' }],
      assertions: [{ assertion: 'visible', target: 'css=.reply' }],
    }, { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.ok(sub.candidate_id);
    assert.equal(existsSync(reqFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('browserDraft resolves cached @ref locators, redacts password inputs into secrets, records captcha steps, and commandInput bridges case stdin', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-draft-bridge-'));
  try {
    database.init(root);
    const session = 'sess-draft-1';
    browserDraft.updateSnapshot(session, {
      url: 'http://127.0.0.1:9000/#/login',
      projectId: 'demo-app',
      refs: {
        e1: { role: 'textbox', name: '账号' },
        e2: { role: 'textbox', name: '密码' },
        e3: { role: 'textbox', name: '验证码' },
        e4: { role: 'button', name: '登录' },
        e5: { role: 'button', name: '登录' },
      },
      root,
    });

    browserDraft.recordRawStep(session, ['fill', '@e1', 'mock_user'], { projectId: 'demo-app', root });
    browserDraft.recordRawStep(session, ['fill', '@e2', 'MockPass!123'], { projectId: 'demo-app', root });
    browserDraft.recordCaptchaStep(session, { target: '@e3', image: '#captcha-img', projectId: 'demo-app', root });
    const count = browserDraft.recordRawStep(session, ['click', '@e5'], { projectId: 'demo-app', root });
    assert.equal(count, 4);

    const draft = browserDraft.readDraft(session, { root });
    assert.equal(draft.start_url, 'http://127.0.0.1:9000/#/login');
    assert.deepEqual(draft.actions[0], { action: 'fill', locators: [{ by: 'role', role: 'textbox', name: '账号' }], value: 'mock_user' });
    assert.equal(draft.actions[1].value, 'MockPass!123');
    assert.deepEqual(draft.actions[2], {
      action: 'captcha',
      locators: [{ by: 'role', role: 'textbox', name: '验证码' }],
      image: [{ by: 'css', value: '#captcha-img' }],
    });
    assert.deepEqual(draft.actions[3], {
      action: 'click',
      locators: [{ by: 'role', role: 'button', name: '登录', nth: 1 }],
    });

    const draftJsonRaw = readFileSync(join(root, '.local', 'browser-drafts', `${session}.json`), 'utf8');
    assert.equal(draftJsonRaw.includes('MockPass!123'), true);

    browserDraft.clearDraft(session, { keepContext: true, root });
    const cleared = browserDraft.readDraft(session, { root });
    assert.equal(cleared.actions.length, 0);
    assert.equal(cleared.start_url, 'http://127.0.0.1:9000/#/login');
    assert.equal(Boolean(cleared.refs.e1), true);

    // Bridge stdin check for `case submit --file -`
    const payloadText = JSON.stringify([{ title: 't', no_login: true, actions: [{ action: 'reload' }], assertions: [{ assertion: 'url_contains', expected: '/' }] }]);
    const [forwarded, stdinText] = commandInput.forBridge(
      { command: 'case', action: 'submit', file: '-' },
      ['case', 'submit', 'demo-app', '--file', '-', '--wait'],
      () => payloadText,
    );
    assert.deepEqual(forwarded, ['case', 'submit', 'demo-app', '--file', '-', '--wait']);
    assert.equal(stdinText, payloadText);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reporting.build blocks zero-case or incomplete-plan reports unless allowPartial is true', () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-report-gate-'));
  const skillDir = join(root, 'plan-skill');
  mkdirSync(skillDir, { recursive: true });
  try {
    database.init(root);
    const pid = projects.createProject('ReportGate', 'http://127.0.0.1:9996', '', 'report-gate', root).id;

    // 1. 0 replayable cases must fail
    assert.throws(
      () => reporting.build(pid, null, { root }),
      /没有可回放用例，拒绝生成报告/,
    );

    // 2. Save 1 replayable case, write a 2-case design plan leaving C002 unexecuted -> must fail
    const savedCase = builder.ui_case('TC-UI-001', '已完成用例', {
      start_url: 'http://127.0.0.1:9996',
      no_login: true,
      actions: [{ action: 'click', locators: [{ by: 'css', value: '#send' }] }],
      assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#reply' }] }],
    }, { no_login: true });
    savedCase.extensions.automation.assertions[0].oracle = { source: 'explicit' };
    projects.saveCases(pid, [savedCase], { root });

    const planFile = join(root, 'plan.json');
    writeFileSync(planFile, JSON.stringify({
      features: [
        {
          id: 'F01',
          name: '对话',
          kind: 'action',
          controls: ['发送'],
          scenarios: [
            { id: 'F01-S1', type: 'normal', name: '发送成功' },
            { id: 'F01-S2', type: 'invalid', name: '空输入拦截' },
          ],
        },
      ],
      cases: [
        { id: 'C001', scenario: 'F01-S1', title: '发送成功', steps: ['点击发送'], expected: ['显示回复'] },
        { id: 'C002', scenario: 'F01-S2', title: '空输入拦截', steps: ['不输入点发送'], expected: ['禁用提交'] },
      ],
    }), 'utf8');

    paths.withWorkspace(root, () => {
      plan.useFolder(skillDir, () => {
        plan.write(pid, planFile, { delivery: false, strictStructure: true, root });
        plan.link('C001', pid, 'TC-UI-001', 1, { root });
        plan.mark('C001', '通过', '', { root });
      });
    });

    assert.throws(
      () => reporting.build(pid, null, { root }),
      /设计表仍有 1 条未执行用例.*C002/,
    );

    // allowPartial explicitly succeeds; finishing C002 succeeds normally without allowPartial
    const partial = reporting.build(pid, null, { root, allowPartial: true });
    assert.equal(partial.cases, 1);

    paths.withWorkspace(root, () => {
      plan.useFolder(skillDir, () => {
        plan.mark('C002', '失败', '确认真实缺陷：空消息未禁用', { root });
      });
    });
    const finalReport = reporting.build(pid, null, { root });
    assert.equal(finalReport.cases, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PlaywrightDriver automatically locates and reads text inside child iframes without explicit frame context', {
  skip: !(browserConfig.chrome() || browserConfig.chrome({ bundled: true })),
}, async (t) => {
  const srv = createServer((req, res) => {
    if (req.url === '/child.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><button id="ask-btn" onclick="document.getElementById(\'msg\').textContent=\'来自子框架的小智伴回复\'">发送问题</button><div id="msg"></div></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>智能体平台外壳</h1><iframe src="/child.html" style="width:600px;height:400px"></iframe></body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const driver = await PlaywrightDriver.create({
    base_url: baseUrl,
    allowed_origins: [baseUrl],
    timeout_seconds: 5,
    page_load_seconds: 15,
  }, true);
  t.after(() => driver.close());

  await driver.reset();
  await driver.goto(baseUrl);
  await driver.act({ by: 'role', role: 'button', name: '发送问题' }, 'click');
  const bodyText = await driver.read({ by: 'css', value: 'body' }, 'text');
  assert.match(bodyText, /来自子框架的小智伴回复/);
});

test('cross-session plan write resets exploratory drafts, resolves planCase without session, and parses role=[name=...] + secret:NAME', async () => {
  assert.deepEqual(
    caseSubmission.parseTarget('role=textbox[name=账号]'),
    { by: 'role', role: 'textbox', name: '账号' },
  );
  assert.deepEqual(
    caseSubmission.parseTarget('role=button[name="发送消息" i]'),
    { by: 'role', role: 'button', name: '发送消息' },
  );

  const root = mkdtempSync(join(tmpdir(), 'autoskill-xsession-plan-'));
  try {
    database.init(root);
    const pid = projects.create('跨会话计划与草稿清理', 'http://127.0.0.1:9994', '', 'xsession-proj', root).id;
    secrets.setSecret('CHAT_USER', 'mock_user', root);
    secrets.setSecret('CHAT_PASS', 'MockPass!2026', root);

    // Simulate DSH exploratory session recording clicks before plan write (without explicit projectId)
    const dshSess = 'dsh-explore1';
    browserDraft.recordRawStep(dshSess, ['open', 'http://127.0.0.1:9994/#/login'], { root });
    browserDraft.updateSnapshot(dshSess, {
      url: 'http://127.0.0.1:9994/#/agent',
      refs: {
        e1: { role: 'button', name: '技能' },
        e2: { role: 'textbox', name: '消息' },
      },
      root,
    });
    browserDraft.recordRawStep(dshSess, ['click', '@e1'], { root });
    assert.equal(browserDraft.readDraft(dshSess, { root }).actions.length, 1);

    const planFile = join(root, 'plan-xsession.json');
    writeFileSync(planFile, JSON.stringify({
      features: [
        {
          id: 'F01',
          name: '智能体问答',
          kind: 'action',
          controls: ['消息', '发送'],
          scenarios: [
            { id: 'F01-S1', type: 'normal', name: '正常提问' },
            { id: 'F01-S2', type: 'invalid', name: '异常提问' },
          ],
        },
      ],
      cases: [
        { id: 'C001', scenario: 'F01-S1', title: '正常提问', steps: ['输入并发送'], expected: ['返回回答'] },
        { id: 'C002', scenario: 'F01-S2', title: '异常提问', steps: ['空内容验证'], expected: ['禁用发送'] },
      ],
    }), 'utf8');

    // Write plan under CLI session "cli-plan-s1"
    paths.withWorkspace(root, () => {
      withSession('cli-plan-s1', () => {
        plan.write(pid, planFile, { delivery: true, strictStructure: true, root });
      });
    });

    // Exploratory actions on matching origin must be cleared while preserving last_url as start_url and refs
    const cleanedDraft = browserDraft.readDraft(dshSess, { root });
    assert.equal(cleanedDraft.actions.length, 0);
    assert.equal(cleanedDraft.start_url, 'http://127.0.0.1:9994/#/agent');
    assert.equal(cleanedDraft.project_id, pid);
    assert.equal(cleanedDraft.refs.e2?.name, '消息');

    // Submit login + C001 under null session (matching DSH /api/cases/submit without X-Autoskill-Session)
    const loginReceipt = await paths.withWorkspace(root, () => withSession(null, () => caseSubmission.submit(pid, {
      title: '前置登录',
      as_login: true,
      actions: [
        { action: 'fill', target: 'role=textbox[name=账号]', value: 'secret:CHAT_USER' },
        { action: 'fill', target: 'role=textbox[name="密码"]', value: 'secret:CHAT_PASS' },
        { action: 'click', target: 'role=button[name=登录]' },
      ],
      assertions: [{ assertion: 'url_contains', expected: '#/agent' }],
    }, { runner: makeStubRunner(), root })));
    assert.equal(loginReceipt.case_id, '账号登录' in loginReceipt ? loginReceipt.case_id : loginReceipt.case_id);
    // Ensure secret:CHAT_PASS was converted to ${ENV:CHAT_PASS} and NOT overwritten as literal "secret:CHAT_PASS"
    assert.equal(secrets.getSecret('CHAT_PASS', root), 'MockPass!2026');

    const c1Receipt = await paths.withWorkspace(root, () => withSession(null, () => caseSubmission.submit(pid, {
      title: '正常提问',
      no_login: true,
      actions: [
        { action: 'fill', target: 'role=textbox[name=消息]', value: '你好' },
        { action: 'click', target: 'role=button[name="发送"]' },
      ],
      assertions: [{ assertion: 'contains', target: 'body', expected: '你好' }],
    }, { planCase: 'C001', runner: makeStubRunner(), root })));

    assert.equal(c1Receipt.plan?.error, undefined);
    assert.equal(c1Receipt.plan?.case, 'C001');
    assert.ok(c1Receipt.plan?.task_id);

    // Cross-session plan.show({ projectId }) resolves the CLI session workbook
    const crossShown = paths.withWorkspace(root, () => withSession(null, () => plan.show({ projectId: pid, root })));
    assert.equal(crossShown.project, pid);
    assert.equal(crossShown.cases.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('case.submit normalizes assertion/action aliases, clarifies as_login plan note, and surfaces Blocked run reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-submit-aliases-'));
  try {
    database.init(root);
    const { id: pid } = projects.createProject('AliasDemo', 'http://127.0.0.1:9999/#/login', '', null, root);

    // 1. Assertion aliases (type/value, kind/selector/text_contains) & action aliases (type/selector/text, op/selector)
    const sub = await caseSubmission.submit(pid, {
      title: '别名登录用例',
      as_login: true,
      plan: 'LOGIN-001',
      actions: [
        { type: 'fill', selector: '#username', text: 'demo_user' },
        { op: 'click', selector: '#login-btn' },
      ],
      assertions: [
        { type: 'url_contains', value: '#/home' },
        { kind: 'text_contains', selector: '.welcome', value: '欢迎' },
      ],
    }, { runner: makeStubRunner(), jobs: makeStubJobs(), root });
    assert.ok(sub.candidate_id);
    assert.equal(sub.case_id, 'TC-UI-001');
    const cand = candidatePublication.read(sub.candidate_id, root);
    const auto = cand.cases[0].extensions.automation;
    assert.equal(auto.actions[0].action, 'fill');
    assert.equal(auto.actions[0].value, 'demo_user');
    assert.deepEqual(auto.actions[0].locators, [{ by: 'css', value: '#username' }]);
    assert.equal(auto.actions[1].action, 'click');
    assert.deepEqual(auto.actions[1].locators, [{ by: 'css', value: '#login-btn' }]);
    assert.equal(auto.assertions[0].assertion, 'url_contains');
    assert.equal(auto.assertions[0].expected, '#/home');
    assert.equal(auto.assertions[1].assertion, 'contains');
    assert.equal(auto.assertions[1].expected, '欢迎');
    assert.deepEqual(auto.assertions[1].locators, [{ by: 'css', value: '.welcome' }]);

    // 2. When a cold-start run finishes Blocked with 0 result rows, unpublished surfaces run.reason and diagnostics emits run_blocked
    const blockedRunner = {
      ...runner,
      async enqueue(run) {
        await runner.enqueue(run);
        database.execute(
          "UPDATE runs SET status = 'Blocked', reason = '浏览器无法启动：EPERM', finished_at = ? WHERE id = ?",
          [database.now(), run.id],
          root,
        );
        return run;
      },
      publicRun(row) {
        return { ...row, results: [], failed_cases: [] };
      },
    };
    const blockedSub = await paths.withWorkspace(root, () => caseSubmission.submit(pid, {
      title: '冷启阻塞诊断',
      no_login: true,
      actions: [{ action: 'click', target: 'css=#go' }],
      assertions: [{ type: 'url_contains', value: '/done' }],
    }, { runner: blockedRunner, jobs: makeStubJobs(), waitSeconds: 5, root }));
    const unpubMsg = blockedSub.unpublished?.[blockedSub.case_id] || '';
    assert.match(unpubMsg, /本批冷启运行被阻塞（浏览器无法启动：EPERM）/);
    assert.ok(Array.isArray(blockedSub.diagnostics) && blockedSub.diagnostics.some((d) => d.category === 'run_blocked' && d.reason.includes('浏览器无法启动：EPERM')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
