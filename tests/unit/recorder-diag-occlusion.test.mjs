import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mjs';
import { DOM_SNAPSHOT_FN } from '../../skills/autoskill/app/autoskill/recorder/context.mjs';
import { attachPageDiag, getDiag } from '../../skills/autoskill/app/autoskill/recorder/controller.mjs';
import { AS_LOGIN_STEP_BUDGET, buildAsLoginStepWarning } from '../../skills/autoskill/app/autoskill/recorder/session.mjs';
import * as traffic from '../../skills/autoskill/app/autoskill/recorder/traffic.mjs';

describe('Recorder live diag ring buffer, traffic anomaly retention, fixed-column occlusion & --as-login guard', () => {
  let server;
  let baseUrl;
  let browser;

  before(async () => {
    server = createServer((req, res) => {
      if (req.url === '/blank-octet') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '0',
        });
        res.end();
        return;
      }
      if (req.url === '/empty-html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body></body></html>');
        return;
      }
      if (req.url === '/diag-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>Diag Host</h1>
          <iframe name="empty_frame" src="/empty-html" style="width:400px;height:120px;"></iframe>
          <iframe name="dl_frame" src="/blank-octet" style="width:400px;height:120px;"></iframe>
          <script>console.error('simulated-console-boom');</script>
        </body></html>`);
        return;
      }
      if (req.url === '/fixed-table') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .wrap { position: relative; width: 600px; height: 220px; }
          .layui-table-main { position: relative; width: 600px; height: 220px; }
          .main-btn { position: absolute; right: 10px; top: 40px; width: 90px; height: 32px; }
          .layui-table-fixed-r {
            position: fixed; left: 480px; top: 0; width: 120px; height: 220px;
            background: #fff; z-index: 20;
          }
          .fixed-btn { position: absolute; right: 10px; top: 40px; width: 90px; height: 32px; }
        </style></head><body>
          <div class="wrap">
            <div class="layui-table-main">
              <button class="main-btn" id="main-detail">订单详情</button>
            </div>
            <div class="layui-table-fixed-r">
              <button class="fixed-btn" id="fixed-detail">订单详情</button>
            </div>
          </div>
        </body></html>`);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    await new Promise((resolveDone) => server.listen(0, '127.0.0.1', resolveDone));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const envExe = process.env.AUTOSKILL_CHROMIUM;
    let exe = null;
    if (envExe !== 'off') {
      exe = (envExe && existsSync(envExe)) ? envExe : (chrome() || chrome({ bundled: true }) || '/usr/bin/chromium');
    }
    if (exe && existsSync(exe)) {
      browser = await chromium.launch({
        executablePath: exe,
        headless: true,
        args: [...QUIET_CHROME_ARGS],
      });
    }
  });

  after(async () => {
    await browser?.close().catch(() => null);
    await new Promise((resolveDone) => server?.close(resolveDone));
  });

  it('retains anomalous GET iframe/document responses (0-byte octet-stream & 4xx/5xx) in traffic.mjs while excluding normal HTML', () => {
    const normalHtml = {
      _resourceType: 'iframe',
      request: { method: 'GET', url: 'http://127.0.0.1/admin/goods.html', headers: [{ name: 'sec-fetch-dest', value: 'iframe' }] },
      response: {
        status: 200,
        headers: [{ name: 'content-type', value: 'text/html; charset=utf-8' }, { name: 'content-length', value: '1024' }],
        content: { mimeType: 'text/html', size: 1024, text: '<html>ok</html>' },
      },
    };
    const octetZero = {
      _resourceType: 'iframe',
      request: { method: 'GET', url: 'http://127.0.0.1/admin/my/password.html', headers: [{ name: 'sec-fetch-dest', value: 'iframe' }] },
      response: {
        status: 200,
        headers: [{ name: 'content-type', value: 'application/octet-stream' }, { name: 'content-length', value: '0' }],
        content: { mimeType: 'application/octet-stream', size: 0, text: '' },
      },
    };
    const http500 = {
      _resourceType: 'document',
      request: { method: 'GET', url: 'http://127.0.0.1/admin/crash.html', headers: [] },
      response: {
        status: 500,
        headers: [{ name: 'content-type', value: 'text/html' }],
        content: { mimeType: 'text/html', size: 12, text: 'Server Error' },
      },
    };

    assert.equal(traffic.category(normalHtml), 'page_navigation');
    assert.equal(traffic.category(octetZero), 'business');
    assert.equal(traffic.category(http500), 'business');

    const [kept] = traffic.selected([normalHtml, octetZero, http500]);
    assert.equal(kept.length, 2);
    assert.ok(kept.some((e) => e.request.url.endsWith('/password.html')));
    assert.ok(kept.some((e) => e.request.url.endsWith('/crash.html')));
  });

  it('captures live responses, anomalies, downloads, console errors, and blank iframes via attachPageDiag/getDiag', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const fakeState = { page, diag: new WeakMap() };
    attachPageDiag(fakeState, page);

    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/diag-host`), { waitUntil: 'load' });
    await page.waitForTimeout(250);

    const diag = await getDiag(fakeState, { recent: 20 });
    assert.ok(diag.recent_responses.some((r) => r.url.endsWith('/diag-host') && r.status === 200));
    assert.ok(
      diag.anomalies.some((a) => a.url.endsWith('/blank-octet') && a.contentType.includes('application/octet-stream')),
      `expected octet-stream anomaly in ${JSON.stringify(diag.anomalies)}`,
    );
    assert.ok(diag.errors.some((e) => e.kind === 'console_error' && e.message.includes('simulated-console-boom')));
    const emptyFrame = diag.frames.find((f) => f.url.endsWith('/empty-html'));
    assert.ok(emptyFrame, 'expected empty_frame to be listed');
    assert.equal(emptyFrame.blank, true);
    assert.equal(emptyFrame.bodyTextLen, 0);

    await context.close();
  });

  it('tags occluded Layui fixed-column duplicate buttons in DOM_SNAPSHOT_FN while leaving the fixed twin unoccluded', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/fixed-table`), { waitUntil: 'load' });

    const docHandle = await page.evaluateHandle(() => document);
    const rows = await docHandle.evaluate(DOM_SNAPSHOT_FN, [true, null]);
    await docHandle.dispose();

    const detailRows = rows.filter((r) => r.name === '订单详情');
    assert.equal(detailRows.length, 2, `expected 2 duplicate buttons, got ${detailRows.length}`);
    const occludedRow = detailRows.find((r) => r.occluded === true);
    const visibleTwin = detailRows.find((r) => !r.occluded);
    assert.ok(occludedRow, 'expected main-table button to be tagged occluded: true');
    assert.ok(String(occludedRow.occluded_by || '').includes('layui-table-fixed-r'));
    assert.ok(visibleTwin, 'expected fixed-column twin button to remain unoccluded');

    await context.close();
  });

  it('emits soft as_login_step_budget_exceeded warning when --as-login reaches >= 12 steps and stays silent otherwise', () => {
    const under = { as_login: true, steps: Array.from({ length: AS_LOGIN_STEP_BUDGET - 1 }, () => ({ action: 'click' })) };
    assert.equal(buildAsLoginStepWarning(under), null);

    const normalLong = { as_login: false, steps: Array.from({ length: 20 }, () => ({ action: 'click' })) };
    assert.equal(buildAsLoginStepWarning(normalLong), null);

    const exceeded = { as_login: true, steps: Array.from({ length: AS_LOGIN_STEP_BUDGET }, () => ({ action: 'click' })) };
    const warn = buildAsLoginStepWarning(exceeded);
    assert.ok(warn);
    assert.equal(warn.warning, 'as_login_step_budget_exceeded');
    assert.equal(warn.step_count, 12);
    assert.ok(warn.hint.includes('record stop'));
  });
});
