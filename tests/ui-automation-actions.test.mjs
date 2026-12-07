import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import { PlaywrightDriver } from '../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import * as ui from '../skills/autoskill/app/autoskill/replay/ui.mjs';

function startFixtureServer() {
  const html = `<!doctype html>
<html>
<body>
  <h1 data-testid="heading">UI Automation Fixture</h1>
  <input data-testid="file-input" type="file" />
  <div data-testid="file-name"></div>
  <button data-testid="submit-btn" disabled>Submit</button>
  <button data-testid="enable-btn">Enable Submit</button>
  <button data-testid="confirm-btn">Delete Item</button>
  <button data-testid="prompt-btn">Rename</button>
  <div data-testid="list">Item-Alpha Item-Beta</div>
  <div data-testid="prompt-out"></div>
  <script>
    const fileInput = document.querySelector('[data-testid="file-input"]');
    fileInput.addEventListener('change', () => {
      const names = Array.from(fileInput.files || []).map((f) => f.name).join(',');
      document.querySelector('[data-testid="file-name"]').textContent = names;
    });
    document.querySelector('[data-testid="enable-btn"]').addEventListener('click', () => {
      document.querySelector('[data-testid="submit-btn"]').disabled = false;
    });
    document.querySelector('[data-testid="confirm-btn"]').addEventListener('click', () => {
      if (window.confirm('Confirm delete?')) {
        document.querySelector('[data-testid="list"]').textContent = 'Item-Beta';
      }
    });
    document.querySelector('[data-testid="prompt-btn"]').addEventListener('click', () => {
      const val = window.prompt('New name?');
      document.querySelector('[data-testid="prompt-out"]').textContent = val || 'cancelled';
    });
  </script>
</body>
</html>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('IR validates upload, dialog, enabled, disabled, not_contains and blocks sensitive upload paths', () => {
  const validCase = {
    start_url: '/',
    actions: [
      { action: 'upload', locators: [{ by: 'testid', value: 'file-input' }], files: ['./demo.txt'] },
      { action: 'dialog', response: 'accept', prompt_text: 'ok' },
    ],
    assertions: [
      { assertion: 'disabled', locators: [{ by: 'testid', value: 'submit-btn' }] },
      { assertion: 'enabled', locators: [{ by: 'testid', value: 'enable-btn' }] },
      { assertion: 'not_contains', locators: [{ by: 'testid', value: 'list' }], expected: 'Item-Alpha' },
    ],
  };
  ir.validate(validCase);

  assert.equal(ir.is_safe_upload_path('/tmp/demo.png'), true);
  assert.equal(ir.is_safe_upload_path('/home/user/.ssh/id_rsa'), false);
  assert.equal(ir.is_safe_upload_path('/opt/antigravity/tokens/github'), false);
  assert.equal(ir.is_safe_upload_path('/data/secrets.json'), false);

  assert.throws(
    () => ir.validate({
      start_url: '/',
      actions: [{ action: 'upload', locators: [{ by: 'testid', value: 'f' }], files: ['/home/a/.ssh/id_ed25519'] }],
      assertions: [],
    }),
    /禁止上传敏感路径/,
  );

  assert.throws(
    () => ir.validate({
      start_url: '/',
      actions: [{ action: 'dialog', response: 'ignore' }],
      assertions: [],
    }),
    /accept 或 dismiss/,
  );
});

test('codegen produces syntactically valid Playwright and Selenium scripts for new actions and assertions', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-codegen-new-'));
  try {
    const uiCase = {
      id: 'TC-NEW-001',
      title: 'Upload dialog and state assertions',
      kind: 'ui',
      extensions: {
        automation: {
          start_url: '/',
          actions: [
            { action: 'upload', locators: [{ by: 'testid', value: 'file-input' }], files: ['/tmp/sample.txt'] },
            { action: 'dialog', response: 'accept', prompt_text: 'NewTitle' },
            { action: 'click', locators: [{ by: 'testid', value: 'confirm-btn' }] },
          ],
          assertions: [
            { assertion: 'disabled', locators: [{ by: 'testid', value: 'submit-btn' }] },
            { assertion: 'enabled', locators: [{ by: 'testid', value: 'enable-btn' }] },
            { assertion: 'not_contains', locators: [{ by: 'testid', value: 'list' }], expected: 'Item-Alpha' },
          ],
        },
      },
    };
    for (const engine of codegen.EXPORT_ENGINES) {
      const code = codegen.script([uiCase], 'http://127.0.0.1:8792', engine);
      const out = join(tmpDir, `check_${engine}.mjs`);
      writeFileSync(out, code, 'utf8');
      const checked = spawnSync(process.execPath, ['--check', out], { encoding: 'utf8', windowsHide: true });
      assert.equal(checked.status, 0, `${engine} syntax check failed: ${checked.stderr}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Playwright replay executes upload, dialog accept/prompt, enabled, disabled, and not_contains end-to-end', async () => {
  const { server, baseUrl } = await startFixtureServer();
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-ui-actions-'));
  const sampleFile = join(tmpDir, 'invoice.txt');
  writeFileSync(sampleFile, 'hello-upload\n', 'utf8');

  const testCase = {
    id: 'TC-UI-NEW-001',
    title: 'End-to-end upload, dialog, enabled/disabled, not_contains',
    kind: 'ui',
    extensions: {
      automation: {
        start_url: '/',
        actions: [
          { assertion: 'disabled', locators: [{ by: 'testid', value: 'submit-btn' }] },
          { action: 'click', locators: [{ by: 'testid', value: 'enable-btn' }] },
          { assertion: 'enabled', locators: [{ by: 'testid', value: 'submit-btn' }] },
          { action: 'upload', locators: [{ by: 'testid', value: 'file-input' }], files: [sampleFile] },
          { assertion: 'contains', locators: [{ by: 'testid', value: 'file-name' }], expected: 'invoice.txt' },
          { action: 'dialog', response: 'dismiss' },
          { action: 'click', locators: [{ by: 'testid', value: 'confirm-btn' }] },
          { assertion: 'contains', locators: [{ by: 'testid', value: 'list' }], expected: 'Item-Alpha' },
          { action: 'dialog', response: 'accept' },
          { action: 'click', locators: [{ by: 'testid', value: 'confirm-btn' }] },
          { assertion: 'not_contains', locators: [{ by: 'testid', value: 'list' }], expected: 'Item-Alpha' },
          { action: 'dialog', response: 'accept', prompt_text: 'Renamed-OK' },
          { action: 'click', locators: [{ by: 'testid', value: 'prompt-btn' }] },
        ],
        assertions: [
          { assertion: 'text', locators: [{ by: 'testid', value: 'prompt-out' }], expected: 'Renamed-OK' },
        ],
      },
    },
  };

  const prevBrowser = process.env.AUTOSKILL_BROWSER;
  if (!prevBrowser) process.env.AUTOSKILL_BROWSER = 'system';
  const config = { base_url: baseUrl, timeout_seconds: 15, page_load_seconds: 30, allowed_origins: [baseUrl] };
  let driver = null;
  try {
    driver = await PlaywrightDriver.create(config, true);
    await driver.reset();
    const result = await ui.runCase(driver, testCase, config, tmpDir, 'shot.png');
    assert.equal(result.status, 'Pass', `Expected Pass, got: ${JSON.stringify(result)}`);
  } finally {
    if (driver) await driver.close();
    if (prevBrowser === undefined) delete process.env.AUTOSKILL_BROWSER;
    else process.env.AUTOSKILL_BROWSER = prevBrowser;
    server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
