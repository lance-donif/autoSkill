// E2E verification for cross-origin OOPIF iframe (frame_enter / frame_exit / child-frame fallback)
// and AI streaming response wait (wait_ai_idle with observed_seconds + 120s replay timeout).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as browserDraft from '../skills/autoskill/app/autoskill/browser-draft.mjs';
import { AttachedPage, DOM_JS, waitForAiIdle } from '../skills/autoskill/app/autoskill/recorder/context.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as replayUi from '../skills/autoskill/app/autoskill/replay/ui.mjs';

const execFileAsync = promisify(execFile);

function chromeSkip() {
  try {
    return browserConfig.chrome() ? false : '缺少 Chromium 浏览器';
  } catch (error) {
    return `缺少 Chromium 浏览器：${error.message}`;
  }
}

function makeSandbox(prefix) {
  const sandboxes = join(homedir(), '.cache', 'autoskill-test-sandboxes');
  mkdirSync(sandboxes, { recursive: true });
  return mkdtempSync(join(sandboxes, prefix));
}

async function startDualOriginServers() {
  // Server B: cross-origin AI chat embed hosted on its own 127.0.0.1 port.
  const chatHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Mock AI Chat</title></head>
<body>
  <main id="chat-root">
    <h2>本地模拟助手</h2>
    <textarea placeholder="给助手发消息" rows="3" cols="40"></textarea>
    <button id="send-btn" type="button" aria-label="发送">发送</button>
    <div id="status-slot"></div>
    <div id="messages"></div>
  </main>
  <script>
    const input = document.querySelector('textarea');
    const sendBtn = document.getElementById('send-btn');
    const statusSlot = document.getElementById('status-slot');
    const messages = document.getElementById('messages');
    sendBtn.addEventListener('click', () => {
      const prompt = (input.value || '').trim();
      const userEl = document.createElement('div');
      userEl.className = 'user-msg';
      userEl.textContent = prompt;
      messages.appendChild(userEl);

      statusSlot.innerHTML = '<button id="busy-indicator" type="button" aria-busy="true">处理中...</button>';
      const replyEl = document.createElement('div');
      replyEl.id = 'ai-reply';
      messages.appendChild(replyEl);

      setTimeout(() => {
        replyEl.textContent = '你好，我是本地模拟助手';
      }, 1200);
      setTimeout(() => {
        replyEl.textContent = '你好，我是本地模拟助手，正在整理回复';
      }, 1600);
      setTimeout(() => {
        replyEl.textContent = '你好，我是本地模拟助手，已完成回答';
        statusSlot.innerHTML = '';
      }, 2000);
    });
  </script>
</body>
</html>`;

  const serverB = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/chat-embed') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(chatHtml);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const portB = serverB.address().port;
  const baseB = `http://127.0.0.1:${portB}`;

  // Server A: portal shell with top nav button and cross-origin iframe (NO id, NO title, only src).
  const portalHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Mock Portal Shell</title></head>
<body>
  <header id="portal-nav">
    <button id="top-nav-btn" type="button">返回工作台</button>
    <span id="portal-status">当前视图：AI 对话</span>
  </header>
  <section id="embed-shell">
    <iframe src="${baseB}/chat-embed" width="640" height="420"></iframe>
  </section>
  <script>
    document.getElementById('top-nav-btn').addEventListener('click', () => {
      document.getElementById('portal-status').textContent = '已返回主工作台';
    });
  </script>
</body>
</html>`;

  const serverA = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/portal') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(portalHtml);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve));
  const portA = serverA.address().port;
  const baseA = `http://127.0.0.1:${portA}`;

  const close = async () => {
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
    await Promise.all([
      new Promise((done) => serverA.close(done)),
      new Promise((done) => serverB.close(done)),
    ]);
  };
  return { serverA, serverB, portA, portB, baseA, baseB, close };
}

function buildConfig(baseA, baseB) {
  return {
    base_url: baseA,
    allowed_origins: [baseA, baseB],
    timeout_seconds: 30,
    browser_headless: true,
    ignore_https_errors: true,
  };
}

test('Test 1: Cross-origin iframe + frame_enter/frame_exit + wait_ai_idle record & cold-start replay', { skip: chromeSkip(), timeout: 90000 }, async (t) => {
  const servers = await startDualOriginServers();
  const sandbox = makeSandbox('cross-origin-ai-t1-');
  const evidenceDir = join(sandbox, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  let recordDriver = null;
  let replayDriver = null;

  t.after(async () => {
    if (recordDriver) await recordDriver.close().catch(() => {});
    if (replayDriver) await replayDriver.close().catch(() => {});
    await servers.close();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const config = buildConfig(servers.baseA, servers.baseB);
  const startUrl = `${servers.baseA}/portal`;

  // 1) Live recording phase on cross-origin portal + embedded AI chat iframe
  recordDriver = await PlaywrightDriver.create(config, true);
  await recordDriver.reset(null, { targetUrl: startUrl });
  await recordDriver.goto(startUrl);
  // Wait for cross-origin iframe to mount its chat UI
  await recordDriver.page.waitForFunction(() => {
    const f = document.querySelector('iframe');
    return Boolean(f && f.src.includes('/chat-embed'));
  });
  const chatFrame = recordDriver.page.frames().find((f) => f.url().includes('/chat-embed'));
  assert.ok(chatFrame, 'cross-origin chat iframe should be mounted');
  await chatFrame.waitForSelector('textarea[placeholder="给助手发消息"]');

  const attached = new AttachedPage('mock-cross-origin-session', {});
  attached.page = recordDriver.page;

  // Resolve cross-origin iframe controls through AttachedPage.deepTarget
  const inputTarget = await attached.deepTarget({ locator: { by: 'css', value: 'textarea[placeholder="给助手发消息"]' }, xpathOnly: true });
  assert.ok(inputTarget, 'deepTarget should resolve textarea inside cross-origin iframe');
  assert.equal(inputTarget.context.length, 1);
  assert.equal(inputTarget.context[0].kind, 'frame');
  assert.ok(inputTarget.context[0].frame_url.includes('/chat-embed'));
  assert.ok(
    inputTarget.context[0].locators.some((l) => l.by === 'xpath' && l.value.includes("contains(@src,'/chat-embed')")),
    `frame locators should include stable contains(@src, ...): ${JSON.stringify(inputTarget.context[0].locators)}`,
  );

  const sendTarget = await attached.deepTarget({ locator: { by: 'css', value: 'button[aria-label="发送"]' }, xpathOnly: true });
  assert.ok(sendTarget, 'deepTarget should resolve send button inside cross-origin iframe');
  assert.equal(sendTarget.context.length, 1);

  const topNavTarget = await attached.deepTarget({ locator: { by: 'css', value: '#top-nav-btn' }, xpathOnly: true });
  assert.ok(topNavTarget, 'deepTarget should resolve top-doc nav button');
  assert.equal(topNavTarget.context.length, 0);

  // Feed recorded actions into browser-draft and verify automatic frame_enter / frame_exit
  const session = 'mock-dsh-cross-origin';
  browserDraft.recordRawStep(session, ['open', startUrl], { root: sandbox });
  browserDraft.recordRawStep(session, ['fill', '@e1', '请介绍一下本地模拟助手'], {
    locators: inputTarget.locators,
    context: inputTarget.context,
    found: inputTarget,
    recordedValue: '请介绍一下本地模拟助手',
    root: sandbox,
  });
  browserDraft.recordRawStep(session, ['click', '@e2'], {
    locators: sendTarget.locators,
    context: sendTarget.context,
    found: sendTarget,
    root: sandbox,
  });

  // Trigger the chat send on the live page and measure waitForAiIdle
  await chatFrame.fill('textarea[placeholder="给助手发消息"]', '请介绍一下本地模拟助手');
  await chatFrame.click('button[aria-label="发送"]');

  const aiWait = await waitForAiIdle(attached, {
    quietMs: 800,
    initialGraceMs: 400,
    timeoutSeconds: 30,
  });
  assert.equal(aiWait.timedOut, false, 'waitForAiIdle should finish before timeout');
  assert.equal(aiWait.sawBusy, true, 'waitForAiIdle should observe aria-busy / 处理中...');
  assert.equal(aiWait.textChanged, true, 'waitForAiIdle should observe streamed reply chunks');
  assert.ok(aiWait.observedSeconds >= 2, `observedSeconds should reflect >=2s stream, got ${aiWait.observedSeconds}`);
  assert.equal(aiWait.replayTimeoutSeconds, aiWait.observedSeconds + 120, 'replayTimeoutSeconds must equal observedSeconds + 120');

  const combinedText = await attached.deepPageText();
  assert.ok(combinedText.includes('你好，我是本地模拟助手，已完成回答'), `deepPageText missing final reply: ${combinedText}`);
  assert.ok(!combinedText.includes('处理中...'), `busy indicator should be gone after waitForAiIdle: ${combinedText}`);

  browserDraft.recordRawStep(session, ['wait', 'ai'], {
    aiWait: {
      observed_seconds: aiWait.observedSeconds,
      timeout_seconds: aiWait.replayTimeoutSeconds,
      quiet_ms: aiWait.quietMs,
    },
    root: sandbox,
  });

  const replyTarget = await attached.deepTarget({ locator: { by: 'css', value: '#ai-reply' }, xpathOnly: true });
  assert.ok(replyTarget, 'deepTarget should resolve #ai-reply inside cross-origin iframe');
  browserDraft.appendStep(session, {
    assertion: 'contains',
    locators: replyTarget.locators,
    context: replyTarget.context,
    expected: '你好，我是本地模拟助手，已完成回答',
  }, { root: sandbox });

  // Return to top document -> browser-draft must auto-insert frame_exit
  browserDraft.recordRawStep(session, ['click', '@e3'], {
    locators: topNavTarget.locators,
    context: topNavTarget.context,
    found: topNavTarget,
    root: sandbox,
  });

  const statusTarget = await attached.deepTarget({ locator: { by: 'css', value: '#portal-status' }, xpathOnly: true });
  assert.ok(statusTarget, 'deepTarget should resolve #portal-status in top document');
  browserDraft.appendStep(session, {
    assertion: 'contains',
    locators: statusTarget.locators,
    context: statusTarget.context,
    expected: '已返回主工作台',
  }, { root: sandbox });

  const draft = browserDraft.readDraft(session, { root: sandbox });
  const compiled = browserDraft.compileDraftSteps(draft, { startUrl });
  const allSteps = [...compiled.actions, ...compiled.assertions];
  const ops = allSteps.map((s) => s.action || `assert:${s.assertion}`);

  // (a) Verify automatic frame_enter & frame_exit placement
  assert.equal(ops[0], 'frame_enter', `expected frame_enter before iframe fill, got: ${JSON.stringify(ops)}`);
  assert.equal(ops[1], 'fill');
  assert.equal(ops[2], 'click');
  assert.equal(ops[3], 'wait_ai_idle');
  assert.equal(ops[4], 'assert:contains');
  assert.equal(ops[5], 'frame_exit', `expected frame_exit when returning to top document, got: ${JSON.stringify(ops)}`);
  assert.equal(ops[6], 'click');
  assert.equal(ops[7], 'assert:contains');

  // (b) Verify wait_ai_idle recorded observed_seconds & timeout_seconds === observed_seconds + 120
  const waitStep = compiled.actions[3];
  assert.equal(waitStep.observed_seconds, aiWait.observedSeconds);
  assert.equal(waitStep.timeout_seconds, waitStep.observed_seconds + 120);

  // Validate compiled automation IR
  const automation = {
    start_url: compiled.start_url,
    actions: compiled.actions,
    assertions: compiled.assertions,
  };
  ir.validate(automation);

  // Close recording browser before cold-start replay
  await recordDriver.close();
  recordDriver = null;

  // (c) Cold-start Playwright replay via replay/ui.mjs
  replayDriver = await PlaywrightDriver.create(config, true);
  await replayDriver.reset(null, { targetUrl: startUrl });
  const caseObj = {
    id: 'TC-CROSS-ORIGIN-001',
    title: '跨源 iframe AI 对话等待并返回主工作台',
    extensions: { automation },
  };
  const outcome = await replayUi.runCase(replayDriver, caseObj, config, evidenceDir, 'cross-origin-ai');
  assert.equal(outcome.status, 'Pass', `cold-start replay failed: ${JSON.stringify(outcome)}`);
  assert.ok(outcome.steps.length >= 8, `expected all steps to execute, got ${outcome.steps.length}`);
});

test('Test 2: Fragile frame XPath drift fallback on cross-origin iframe', { skip: chromeSkip(), timeout: 60000 }, async (t) => {
  const servers = await startDualOriginServers();
  const sandbox = makeSandbox('cross-origin-ai-t2-');
  const evidenceDir = join(sandbox, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  let driver = null;

  t.after(async () => {
    if (driver) await driver.close().catch(() => {});
    await servers.close();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const config = buildConfig(servers.baseA, servers.baseB);
  const startUrl = `${servers.baseA}/portal`;

  // Legacy case with broken fragile positional XPath in step.context targeting cross-origin iframe element
  const brokenFrameContext = [
    {
      kind: 'frame',
      locators: [{ by: 'xpath', value: ".//*[@id='app']/div[99]/iframe[1]" }],
    },
  ];

  const automation = {
    start_url: startUrl,
    actions: [
      {
        action: 'fill',
        locators: [{ by: 'placeholder', value: '给助手发消息' }],
        context: brokenFrameContext,
        value: '测试脆弱 XPath 漂移兜底',
      },
      {
        action: 'click',
        locators: [{ by: 'xpath', value: "//button[@aria-label='发送']" }],
        context: brokenFrameContext,
      },
      {
        action: 'wait_ai_idle',
        observed_seconds: 2,
        timeout_seconds: 122,
        quiet_ms: 800,
      },
    ],
    assertions: [
      {
        assertion: 'contains',
        locators: [{ by: 'css', value: '#ai-reply' }],
        context: brokenFrameContext,
        expected: '你好，我是本地模拟助手，已完成回答',
      },
    ],
  };
  ir.validate(automation);

  driver = await PlaywrightDriver.create(config, true);
  await driver.reset(null, { targetUrl: startUrl });
  const outcome = await replayUi.runCase(
    driver,
    { id: 'TC-CROSS-ORIGIN-002', title: '脆弱 iframe XPath 漂移兜底', extensions: { automation } },
    config,
    evidenceDir,
    'fragile-frame-fallback',
  );
  assert.equal(outcome.status, 'Pass', `fragile frame XPath fallback failed: ${JSON.stringify(outcome)}`);
  assert.ok(outcome.steps.length >= 4, `expected all steps to execute, got ${outcome.steps.length}`);
});

test('Test 3: codegen.mjs export, ir.mjs validation, and dom.js iframe xpathLocators', { skip: chromeSkip(), timeout: 60000 }, async (t) => {
  const servers = await startDualOriginServers();
  const sandbox = makeSandbox('cross-origin-ai-t3-');
  let driver = null;

  t.after(async () => {
    if (driver) await driver.close().catch(() => {});
    await servers.close();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  // 1) ir.mjs validation & describe()
  const validAutomation = {
    start_url: `${servers.baseA}/portal`,
    actions: [
      {
        action: 'frame_enter',
        locators: [
          { by: 'xpath', value: "//iframe[contains(@src,'/chat-embed')]" },
          { by: 'xpath', value: '//iframe' },
        ],
        frame_url: `${servers.baseB}/chat-embed`,
      },
      {
        action: 'fill',
        locators: [{ by: 'placeholder', value: '给助手发消息' }],
        value: '你好',
      },
      {
        action: 'click',
        locators: [{ by: 'xpath', value: "//button[@aria-label='发送']" }],
      },
      {
        action: 'wait_ai_idle',
        observed_seconds: 3,
        timeout_seconds: 123,
        quiet_ms: 1500,
        busy_text: ['处理中...'],
      },
      {
        assertion: 'contains',
        locators: [{ by: 'css', value: '#ai-reply' }],
        expected: '已完成回答',
      },
      {
        action: 'frame_exit',
        to: 'top',
      },
    ],
    assertions: [],
  };
  ir.validate(validAutomation);
  assert.match(ir.describe(validAutomation.actions[0]), /进入 iframe/);
  assert.match(ir.describe(validAutomation.actions[3]), /等待 AI 回复完成/);
  assert.match(ir.describe(validAutomation.actions[5]), /离开 iframe/);

  // Negative IR validation checks
  assert.throws(() => ir.validate({
    start_url: `${servers.baseA}/portal`,
    actions: [{ action: 'frame_enter', locators: [{ by: 'xpath', value: '//iframe' }], frame_url: 123 }],
    assertions: [],
  }), /frame_url/);
  assert.throws(() => ir.validate({
    start_url: `${servers.baseA}/portal`,
    actions: [{ action: 'wait_ai_idle', timeout_seconds: 999 }],
    assertions: [],
  }), /timeout_seconds/);
  assert.throws(() => ir.validate({
    start_url: `${servers.baseA}/portal`,
    actions: [{ action: 'wait_ai_idle', observed_seconds: -1 }],
    assertions: [],
  }), /observed_seconds/);

  // 2) codegen.mjs export check
  const exportedJs = codegen.script(
    [{ id: 'TC-CROSS-ORIGIN-003', title: '跨源 iframe 与 AI 等待脚本导出', extensions: { automation: validAutomation } }],
    servers.baseA,
    'playwright',
  );
  assert.ok(exportedJs.includes("'frame_enter'") || exportedJs.includes('"frame_enter"'), 'exported script missing frame_enter');
  assert.ok(exportedJs.includes("'frame_exit'") || exportedJs.includes('"frame_exit"'), 'exported script missing frame_exit');
  assert.ok(exportedJs.includes("'wait_ai_idle'") || exportedJs.includes('"wait_ai_idle"'), 'exported script missing wait_ai_idle');
  assert.ok(exportedJs.includes('enterFrame('), 'exported script missing enterFrame helper');
  assert.ok(exportedJs.includes('exitFrame('), 'exported script missing exitFrame helper');
  assert.ok(exportedJs.includes('readAiState('), 'exported script missing readAiState helper');
  assert.ok(exportedJs.includes('page.frames()'), 'exported script missing child-frame fallback');

  // Verify exported JS passes Node syntax check
  const outPath = join(sandbox, 'exported-cross-origin-ai.mjs');
  writeFileSync(outPath, exportedJs, 'utf8');
  await execFileAsync(process.execPath, ['--check', outPath]);

  // 3) dom.js xpathLocators on an <iframe> without id/title
  const config = buildConfig(servers.baseA, servers.baseB);
  driver = await PlaywrightDriver.create(config, true);
  await driver.reset(null, { targetUrl: `${servers.baseA}/portal` });
  await driver.goto(`${servers.baseA}/portal`);

  const iframeLocators = await driver.page.evaluate((domSource) => {
    const iframe = document.querySelector('iframe');
    const dom = new Function('root', `return (${domSource})(root);`)(document);
    return dom.xpathLocators(iframe);
  }, DOM_JS);

  assert.ok(Array.isArray(iframeLocators) && iframeLocators.length >= 2, `expected >=2 xpath locators, got: ${JSON.stringify(iframeLocators)}`);
  assert.ok(
    iframeLocators.some((loc) => loc.by === 'xpath' && loc.value === "//iframe[contains(@src,'/chat-embed')]"),
    `expected contains(@src,'/chat-embed') locator, got: ${JSON.stringify(iframeLocators)}`,
  );
  assert.ok(
    iframeLocators.some((loc) => loc.by === 'xpath' && loc.value === '//iframe'),
    `expected bare //iframe locator, got: ${JSON.stringify(iframeLocators)}`,
  );
});
