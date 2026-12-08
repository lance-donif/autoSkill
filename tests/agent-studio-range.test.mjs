// HTTP contract and real Chromium E2E verification for the 3-tier Agent Studio target range.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import {
  makeServer,
  MAX_UPLOAD_BYTES,
  NAME_MAX_LEN,
  SEED_AGENTS,
  validateCreateAgent,
  validatePublishPayload,
} from '../skills/autoskill/examples/agent-studio/server.mjs';

function findLocalPlaywrightChromes() {
  const found = [];
  const home = homedir();
  for (const base of [join(home, '.local', 'pw-browsers'), join(home, '.cache', 'ms-playwright')]) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base).sort().reverse()) {
      if (!entry.startsWith('chromium')) continue;
      for (const sub of [
        join(base, entry, 'chrome-linux64', 'chrome'),
        join(base, entry, 'chrome-linux', 'chrome'),
        join(base, entry, 'chrome-win64', 'chrome.exe'),
        join(base, entry, 'chrome-win', 'chrome.exe'),
      ]) {
        if (existsSync(sub)) found.push(sub);
      }
    }
  }
  return found;
}

function resolveChromiumPath() {
  const candidates = [
    process.env.AUTOSKILL_CHROMIUM,
    browserConfig.chrome(),
    ...findLocalPlaywrightChromes(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

async function closeServer(server) {
  await new Promise((done) => {
    server.close(() => done());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

async function startRangeServer(t) {
  const server = await makeServer(0, '127.0.0.1');
  t.after(() => closeServer(server));
  return { server, origin: `http://127.0.0.1:${server.serverPort}` };
}

async function startBrowserFixture(t) {
  const server = await makeServer(0, '127.0.0.1');
  const executablePath = resolveChromiumPath();
  assert.ok(executablePath, 'Chromium executable must be available for target-range E2E verification');
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  t.after(async () => {
    await browser.close();
    await closeServer(server);
  });
  return { server, browser, origin: `http://127.0.0.1:${server.serverPort}` };
}

async function jsonReq(origin, path, { method = 'GET', body } = {}) {
  const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

test('unit validators enforce name length, deduplication, file constraints, and semver rules', () => {
  const existing = [{ name: '已有智能体' }];
  const [okAgent, noErr] = validateCreateAgent({
    versionType: '智能体V2.0',
    name: '合规助手',
    domain: '企业服务域',
    description: '自动审查合同条款',
    knowledgeFile: { name: 'clauses.pdf', size: 2048 },
  }, existing);
  assert.deepEqual(noErr, {});
  assert.equal(okAgent.name, '合规助手');

  const [, dupErr] = validateCreateAgent({
    name: '已有智能体',
    domain: '企业服务域',
    description: '重复名称测试',
  }, existing);
  assert.ok(dupErr.name);

  const [, longErr] = validateCreateAgent({
    name: '智'.repeat(NAME_MAX_LEN + 1),
    domain: '科技创新域V2.0',
    description: '超长名称测试',
  }, existing);
  assert.ok(longErr.name);

  const [, extErr] = validateCreateAgent({
    name: '文件校验A',
    domain: '企业服务域',
    description: '非法后缀',
    knowledgeFile: { name: 'malware.exe', size: 120 },
  });
  assert.ok(extErr.knowledgeFile);

  const [, emptyFileErr] = validateCreateAgent({
    name: '文件校验B',
    domain: '企业服务域',
    description: '空文件',
    knowledgeFile: { name: 'empty.txt', size: 0 },
  });
  assert.ok(emptyFileErr.knowledgeFile);

  const [, hugeFileErr] = validateCreateAgent({
    name: '文件校验C',
    domain: '企业服务域',
    description: '超大文件',
    knowledgeFile: { name: 'large.pdf', size: MAX_UPLOAD_BYTES + 1 },
  });
  assert.ok(hugeFileErr.knowledgeFile);

  const [, badPubErr] = validatePublishPayload({
    releaseVersion: '1.0.0',
    releaseNotes: '',
    channels: [],
  });
  assert.ok(badPubErr.releaseVersion);
  assert.ok(badPubErr.releaseNotes);
  assert.ok(badPubErr.channels);
});

test('HTTP endpoints serve static pages, block traversal, and support full state lifecycle', async (t) => {
  const { origin } = await startRangeServer(t);

  const health = await jsonReq(origin, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { status: 'ok', service: 'agent-studio' });

  for (const pagePath of ['/', '/config.html', '/publish.html', '/app.js', '/styles.css']) {
    const res = await fetch(`${origin}${pagePath}`);
    assert.equal(res.status, 200, `Expected 200 for ${pagePath}`);
  }

  const traversal = await fetch(`${origin}/../../package.json`);
  assert.equal(traversal.status, 404);

  const methodDenied = await fetch(`${origin}/index.html`, { method: 'POST' });
  assert.equal(methodDenied.status, 405);

  const initial = await jsonReq(origin, '/api/agents');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.total, SEED_AGENTS.length);

  const created = await jsonReq(origin, '/api/agents', {
    method: 'POST',
    body: {
      versionType: '智能体V1.0',
      name: 'HTTP测试智能体',
      domain: '智能制造域',
      description: '通过接口创建',
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.status, '草稿');

  const reset = await jsonReq(origin, '/api/test/reset', { method: 'POST' });
  assert.equal(reset.status, 200);
  const afterReset = await jsonReq(origin, '/api/agents');
  assert.equal(afterReset.data.total, SEED_AGENTS.length);
});

test('Chromium E2E: global portal sider, list filtering, custom version tabs, and hover-only actions', async (t) => {
  const { origin, browser } = await startBrowserFixture(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });

  // Verify left global portal navigation sidebar has 1 active target + 7 unrelated enterprise modules.
  const sider = page.locator('aside.global-sider[role="navigation"]');
  assert.equal(await sider.isVisible(), true);
  assert.equal(await sider.locator('.sider-item').count(), 8);
  assert.equal(await sider.locator('.sider-item.active').textContent(), '智能体管理');

  await sider.locator('.sider-item', { hasText: '账单与配额' }).click();
  assert.equal(await page.locator('#module-placeholder').isVisible(), true);
  assert.match(await page.locator('#placeholder-module-title').textContent(), /非当前迭代模块/);

  await sider.locator('.sider-item', { hasText: '智能体管理' }).click();
  assert.equal(await page.locator('#module-placeholder').isVisible(), false);
  assert.equal(await page.locator('.agent-card').count(), 3);

  // Verify custom version tabs intentionally omit role="button" and filter accurately.
  const v1Tab = page.locator('#version-filter-bar .version-tab', { hasText: '智能体V1.0' });
  assert.equal(await v1Tab.getAttribute('role'), null);
  await v1Tab.click();
  await page.waitForFunction(() => document.querySelectorAll('.agent-card').length === 1);
  assert.match(await page.locator('.agent-card .agent-name').first().textContent(), /研发评审纪要归档机器人/);

  await page.locator('#version-filter-bar .version-tab', { hasText: '智能体V2.0' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.agent-card').length === 2);

  await page.locator('#version-filter-bar .version-tab', { hasText: '全部' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.agent-card').length === 3);

  // Real-time search and clear restore.
  await page.fill('#search-input', '企业服务');
  await page.waitForFunction(() => document.querySelectorAll('.agent-card').length === 1);
  assert.match(await page.locator('.agent-card .agent-name').first().textContent(), /企业服务工单分派助手/);

  await page.click('#clear-search');
  await page.waitForFunction(() => document.querySelectorAll('.agent-card').length === 3);
  assert.equal(await page.inputValue('#search-input'), '');

  // Verify card action bar is hidden until hovering the card.
  await page.mouse.move(5, 5);
  const firstCard = page.locator('.agent-card').first();
  const hiddenStyle = await firstCard.locator('.card-actions').evaluate((el) => {
    const cs = window.getComputedStyle(el);
    return { opacity: cs.opacity, pointerEvents: cs.pointerEvents };
  });
  assert.equal(hiddenStyle.opacity, '0');
  assert.equal(hiddenStyle.pointerEvents, 'none');

  await firstCard.hover();
  await page.waitForFunction(() => {
    const bar = document.querySelector('.agent-card .card-actions');
    const cs = window.getComputedStyle(bar);
    return cs.opacity === '1' && cs.pointerEvents === 'auto';
  });

  assert.deepEqual(pageErrors, []);
  await context.close();
});

test('Chromium E2E: upload validations, create->config->publish->modify->disable/enable->delete full flow', async (t) => {
  const { origin, browser } = await startBrowserFixture(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await page.click('#open-create-modal');
  const createDialog = page.getByRole('dialog', { name: '创建智能体' });
  await createDialog.waitFor({ state: 'visible' });
  assert.equal(await createDialog.isVisible(), true);

  // Deduplication and 32-char boundary checks on agent name.
  await page.fill('#agent-name', '科技政策问答助手');
  await page.selectOption('#agent-domain', '科技创新域V2.0');
  await page.fill('#agent-desc', '验证重名拦截');
  await page.click('#confirm-create');
  assert.match(await page.locator('#create-error').textContent(), /已存在/);

  await page.fill('#agent-name', '超'.repeat(33));
  await page.click('#confirm-create');
  assert.match(await page.locator('#create-error').textContent(), /32/);

  // File upload checks on hidden 1x1 file input: bad ext, 0-byte, >2MB, valid preview, and remove.
  await page.setInputFiles('#knowledge-file', {
    name: 'installer.exe',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('MZ-mock-binary'),
  });
  assert.equal(await page.locator('#upload-error').isVisible(), true);
  assert.match(await page.locator('#upload-error').textContent(), /不支持/);

  await page.setInputFiles('#knowledge-file', {
    name: 'bundle.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('PK-mock-archive'),
  });
  assert.match(await page.locator('#upload-error').textContent(), /不支持/);

  await page.setInputFiles('#knowledge-file', {
    name: 'empty.txt',
    mimeType: 'text/plain',
    buffer: Buffer.alloc(0),
  });
  assert.match(await page.locator('#upload-error').textContent(), /0 字节/);

  await page.setInputFiles('#knowledge-file', {
    name: 'oversized.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.alloc(MAX_UPLOAD_BYTES + 16, 0x41),
  });
  assert.match(await page.locator('#upload-error').textContent(), /2MB/);

  await page.setInputFiles('#knowledge-file', {
    name: 'temp-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Temporary knowledge notes'),
  });
  assert.equal(await page.locator('#upload-error').isVisible(), false);
  assert.equal(await page.locator('#file-preview').isVisible(), true);
  assert.match(await page.locator('#file-preview-name').textContent(), /temp-notes\.txt/);

  await page.click('#remove-file');
  assert.equal(await page.locator('#file-preview').isVisible(), false);

  await page.setInputFiles('#knowledge-file', {
    name: 'sop-handbook.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-mock-sop-content'),
  });
  assert.match(await page.locator('#file-preview-name').textContent(), /sop-handbook\.pdf/);

  // Create agent and assert automatic redirect to Tier 2 /config.html?id=<appId>.
  const agentName = '产线质检协同智能体';
  await page.fill('#agent-name', agentName);
  await page.selectOption('#agent-domain', '智能制造域');
  await page.fill('#agent-desc', '面向产线缺陷检测与排障指导的协同智能体');
  await Promise.all([
    page.waitForURL(/\/config\.html\?id=app-\d+/),
    page.click('#confirm-create'),
  ]);

  assert.equal(await page.locator('aside.global-sider .sider-item.active').textContent(), '智能体管理');
  assert.equal(await page.locator('#config-agent-name').textContent(), agentName);
  assert.equal(await page.locator('#config-status-badge').textContent(), '草稿');

  // Exercise orchestration prompt, [role="switch"], debug chat, and draft save.
  const kbSwitch = page.getByRole('switch', { name: '知识库检索开关' });
  assert.equal(await kbSwitch.getAttribute('aria-checked'), 'true');
  await kbSwitch.click();
  assert.equal(await kbSwitch.getAttribute('aria-checked'), 'false');
  await kbSwitch.click();
  assert.equal(await kbSwitch.getAttribute('aria-checked'), 'true');

  await page.fill('#system-prompt', '你是产线质检专家，请输出缺陷等级与返修步骤。');
  await page.click('#save-config');
  await page.waitForSelector('#config-notice:not([hidden])');
  assert.equal(await page.locator('#config-notice').textContent(), '配置已保存');
  assert.equal(await page.locator('#config-status-badge').textContent(), '草稿');

  await page.fill('#debug-input', '发现焊点虚焊该如何处置？');
  await page.click('#debug-send');
  await page.waitForFunction(() => document.querySelectorAll('#debug-messages .debug-msg').length === 2);
  assert.equal(await page.inputValue('#debug-input'), '');
  assert.match(await page.locator('#debug-messages').textContent(), /已收到您的调试消息/);

  // Navigate to Tier 3 /publish.html and verify hidden checkbox interaction.
  await Promise.all([
    page.waitForURL(/\/publish\.html\?id=app-\d+/),
    page.click('#go-publish'),
  ]);
  assert.equal(await page.locator('aside.global-sider .sider-item.active').textContent(), '智能体管理');
  assert.equal(await page.inputValue('#release-version'), 'v0.0.1');

  // Verify validation when 0 channels are selected.
  await page.fill('#release-notes', '首发上线产线质检知识检索能力');
  await page.click('#confirm-publish');
  assert.match(await page.locator('#publish-error').textContent(), /至少勾选 1 个发布渠道/);

  // Check hidden Ant-style 0x0 checkboxes via wrapper label click and DOM click penetration.
  await page.locator('label.ant-checkbox-wrapper', { hasText: 'Web网页端' }).click();
  await page.locator('input[name="channel"][value="api"]').dispatchEvent('click');
  assert.equal(await page.locator('input[name="channel"][value="web"]').isChecked(), true);
  assert.equal(await page.locator('input[name="channel"][value="api"]').isChecked(), true);
  await page.fill('#release-version', 'v1.0.1');

  await Promise.all([
    page.waitForURL(`${origin}/`),
    page.click('#confirm-publish'),
  ]);

  // Verify published status and version on list card, then edit config to trigger modified-unpublished state.
  const createdCard = page.locator('.agent-card', { hasText: agentName });
  assert.equal(await createdCard.locator('.status-badge').textContent(), '已发布');
  assert.match(await createdCard.textContent(), /v1\.0\.1/);

  await createdCard.hover();
  await Promise.all([
    page.waitForURL(/\/config\.html\?id=app-\d+/),
    createdCard.locator('.action-config').click(),
  ]);
  assert.equal(await page.locator('#config-status-badge').textContent(), '已发布');

  await page.fill('#system-prompt', '你是产线质检专家（V2修订版），请补充安全防护提醒。');
  await page.click('#save-config');
  await page.waitForFunction(() => document.getElementById('config-status-badge')?.textContent === '有改动未发布');
  assert.equal(await page.locator('#config-notice').textContent(), '智能体有改动未发布');

  // Re-publish to restore published state, then verify disable/enable and delete cancel/confirm on list page.
  await Promise.all([
    page.waitForURL(/\/publish\.html\?id=app-\d+/),
    page.click('#go-publish'),
  ]);
  await page.fill('#release-version', 'v1.0.2');
  await page.fill('#release-notes', '补充安全防护提示词规则');
  await page.locator('label.ant-checkbox-wrapper', { hasText: '企微机器人' }).click();
  await Promise.all([
    page.waitForURL(`${origin}/`),
    page.click('#confirm-publish'),
  ]);

  const publishedCard = page.locator('.agent-card', { hasText: agentName });
  assert.equal(await publishedCard.locator('.status-badge').textContent(), '已发布');
  assert.match(await publishedCard.textContent(), /v1\.0\.2/);

  // Hover -> Disable -> Disabled state -> Hover -> Enable -> Published state.
  await publishedCard.hover();
  await publishedCard.locator('.action-disable').click();
  await page.waitForFunction(
    (targetName) => {
      const cards = Array.from(document.querySelectorAll('.agent-card'));
      const match = cards.find((c) => c.textContent.includes(targetName));
      return match?.querySelector('.status-badge')?.textContent === '已停用';
    },
    agentName,
  );

  await publishedCard.hover();
  await publishedCard.locator('.action-enable').click();
  await page.waitForFunction(
    (targetName) => {
      const cards = Array.from(document.querySelectorAll('.agent-card'));
      const match = cards.find((c) => c.textContent.includes(targetName));
      return match?.querySelector('.status-badge')?.textContent === '已发布';
    },
    agentName,
  );

  // Delete confirmation dialog: Cancel keeps card, Confirm deletes card.
  await publishedCard.hover();
  await publishedCard.locator('.action-delete').click();
  const deleteDialog = page.getByRole('dialog', { name: '删除确认' });
  assert.equal(await deleteDialog.isVisible(), true);
  await page.click('#cancel-delete');
  assert.equal(await deleteDialog.isVisible(), false);
  assert.equal(await publishedCard.count(), 1);

  await publishedCard.hover();
  await publishedCard.locator('.action-delete').click();
  assert.equal(await deleteDialog.isVisible(), true);
  await page.click('#confirm-delete');
  await page.waitForFunction(
    (targetName) => !Array.from(document.querySelectorAll('.agent-card')).some((c) => c.textContent.includes(targetName)),
    agentName,
  );
  assert.equal(await page.locator('.agent-card').count(), 3);

  assert.deepEqual(pageErrors, []);
  await context.close();
});
