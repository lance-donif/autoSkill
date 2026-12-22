import assert from 'node:assert/strict';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import { DOM_SNAPSHOT_FN } from '../../skills/autoskill/app/autoskill/recorder/context.mts';
import { attachPageDiag, getDiag } from '../../skills/autoskill/app/autoskill/recorder/controller.mts';
import { AS_LOGIN_STEP_BUDGET, buildAsLoginStepWarning } from '../../skills/autoskill/app/autoskill/recorder/session.mts';
import { evaluateDesignBranchQuota } from '../../skills/autoskill/app/autoskill/design/branch-quota.mts';
import * as traffic from '../../skills/autoskill/app/autoskill/recorder/traffic.mts';
import { DISMISS_POST_LOGIN_NOTICE_FN } from '../../skills/autoskill/app/autoskill/replay/ui.mts';

interface DiagSnapshot {
  active_dialog?: { type: string; message: string } | null;
  recent_responses: Array<{ url: string; status: number }>;
  anomalies: Array<{ url: string; contentType: string }>;
  errors: Array<{ kind: string; message: string }>;
  frames: Array<{ url: string; blank?: boolean; bodyTextLen?: number | null }>;
}

interface DomSnapshotRow {
  name?: string;
  occluded?: boolean;
  occluded_by?: string;
}

void describe('Recorder live diag ring buffer, traffic anomaly retention, fixed-column occlusion & --as-login guard', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let browser: Browser | undefined;

  before(async () => {
    const fixture = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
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
      if (req.url === '/modal-notice') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 9998; }
          .layui-layer-dialog { position: fixed; left: 100px; top: 80px; width: 320px; height: 140px; background: #fff; z-index: 9999; }
          .chk-wrap { position: relative; width: 24px; height: 24px; }
          .chk-wrap input { position: absolute; inset: 0; opacity: 0.01; }
          .chk-skin { position: absolute; inset: 0; background: #eee; }
        </style></head><body>
          <div id="shade1" class="layui-layer-shade"></div>
          <div id="notice1" class="layui-layer layui-layer-dialog">
            <div class="layui-layer-title">提示</div>
            <div class="layui-layer-content">温馨提示：演示站数据每日重置</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="document.getElementById('shade1').remove();document.getElementById('notice1').remove();">确定</a></div>
          </div>
          <div id="danger1" class="layui-layer layui-layer-dialog" style="top:260px;">
            <div class="layui-layer-title">确认</div>
            <div class="layui-layer-content">确定删除该商品吗？</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="window.__dangerClicked=true;">确定</a><a>取消</a></div>
          </div>
          <div id="formModal" class="layui-layer" style="position:fixed;left:460px;top:80px;width:200px;height:100px;z-index:9999;background:#fff;">
            <div class="chk-wrap"><input id="modal-chk" type="checkbox" aria-label="同意协议" /><div class="chk-skin"></div></div>
          </div>
        </body></html>`);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    server = fixture.server;
    baseUrl = fixture.url;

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
    if (server) await closeHttpServer(server);
  });

  void it('retains anomalous GET iframe/document responses (0-byte octet-stream & 4xx/5xx) in traffic.mjs while excluding normal HTML', () => {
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

    const http304 = {
      url: 'http://127.0.0.1/api/304',
      method: 'GET',
      status: 304,
      resource_type: 'document',
      response_headers: {},
      response_size: 0,
    };
    const http302 = {
      url: 'http://127.0.0.1/admin',
      method: 'GET',
      status: 302,
      resource_type: 'document',
      response_headers: { location: '/admin/' },
      response_size: 0,
    };

    assert.equal(traffic.category(normalHtml), 'page_navigation');
    assert.equal(traffic.category(octetZero), 'navigation_anomaly');
    assert.equal(traffic.category(http500), 'navigation_anomaly');
    assert.equal(traffic.category(http304), 'page_navigation');
    assert.equal(traffic.category(http302), 'page_navigation');

    const [kept] = traffic.selected([normalHtml, octetZero, http500, http304, http302]);
    assert.equal(kept.length, 2);
    assert.ok(kept.some((e) => (e.request?.url ?? '').endsWith('/password.html')));
    assert.ok(kept.some((e) => (e.request?.url ?? '').endsWith('/crash.html')));
    assert.equal(traffic.selected([http304, http302], 'http://127.0.0.1').length, 0);
  });

  void it('captures live responses, anomalies, downloads, console errors, and blank iframes via attachPageDiag/getDiag', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const fakeState = { page, diag: new WeakMap() };
    attachPageDiag(fakeState, page);

    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/diag-host`), { waitUntil: 'load' });
    await page.waitForTimeout(250);

    const diag = (await getDiag(fakeState, { recent: 20 })) as unknown as DiagSnapshot;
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

  void it('tags occluded Layui fixed-column duplicate buttons in DOM_SNAPSHOT_FN while leaving the fixed twin unoccluded', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/fixed-table`), { waitUntil: 'load' });

    const docHandle = await page.evaluateHandle(() => (globalThis as unknown as { document: unknown }).document);
    const rows = await docHandle.evaluate(
      DOM_SNAPSHOT_FN as unknown as (doc: unknown, arg: [boolean, null]) => DomSnapshotRow[],
      [true, null] as [boolean, null],
    );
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

  void it('emits soft as_login_step_budget_exceeded warning when --as-login reaches >= 12 steps and stays silent otherwise', () => {
    const under = { project_id: '', refs: {}, as_login: true, steps: Array.from({ length: AS_LOGIN_STEP_BUDGET - 1 }, () => ({ action: 'click' })) };
    assert.equal(buildAsLoginStepWarning(under), null);

    const normalLong = { project_id: '', refs: {}, as_login: false, steps: Array.from({ length: 20 }, () => ({ action: 'click' })) };
    assert.equal(buildAsLoginStepWarning(normalLong), null);

    const exceeded = { project_id: '', refs: {}, as_login: true, steps: Array.from({ length: AS_LOGIN_STEP_BUDGET }, () => ({ action: 'click' })) };
    const warn = buildAsLoginStepWarning(exceeded);
    assert.ok(warn);
    assert.equal(warn.warning, 'as_login_step_budget_exceeded');
    assert.equal(warn.step_count, 12);
    assert.ok(warn.hint.includes('record stop'));
  });

  void it('guards getDiag against active JS dialogs and preserves hash-SPA routes in evaluateDesignBranchQuota', async () => {
    const fakeDialogState = {
      page: { frames: () => [{ url: () => 'http://127.0.0.1/login', name: () => '' }], mainFrame: () => null },
      diag: new WeakMap(),
      dialog: { type: () => 'alert', message: () => '密码不能为空' },
    } as unknown as Parameters<typeof getDiag>[0];
    const diagWithDialog = (await getDiag(fakeDialogState)) as unknown as DiagSnapshot;
    assert.deepEqual(diagWithDialog.active_dialog, { type: 'alert', message: '密码不能为空' });
    assert.equal(diagWithDialog.frames[0]?.bodyTextLen, null);

    const quota = evaluateDesignBranchQuota(
      { pages: [{ url: 'http://127.0.0.1:8080/#/a', controls: [] }, { url: 'http://127.0.0.1:8080/#/b', controls: [] }] },
      [{ url: 'http://127.0.0.1:8080/#/a' }, { url: 'http://127.0.0.1:8080/#/b' }],
    );
    assert.equal(quota.summary.total_pages, 2);
  });

  void it('auto-dismisses non-destructive post-login notice modals without touching destructive dialogs or flagging self-occlusion', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/modal-notice`), { waitUntil: 'load' });

    const docHandle = await page.evaluateHandle(() => (globalThis as unknown as { document: unknown }).document);
    const rows = await docHandle.evaluate(
      DOM_SNAPSHOT_FN as unknown as (doc: unknown, arg: [boolean, null]) => DomSnapshotRow[],
      [true, null] as [boolean, null],
    );
    await docHandle.dispose();
    const modalCheckbox = rows.find((r) => r.name === '同意协议');
    assert.ok(modalCheckbox, 'expected checkbox inside fixed modal');
    assert.notEqual(modalCheckbox.occluded, true);

    const skippedCount = await page.evaluate(DISMISS_POST_LOGIN_NOTICE_FN, ['确定']);
    assert.equal(skippedCount, 0);
    const dismissedCount = await page.evaluate(DISMISS_POST_LOGIN_NOTICE_FN, []);
    assert.equal(dismissedCount, 1);
    const stateAfter = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { getElementById: (id: string) => unknown };
        __dangerClicked?: boolean;
      };
      return {
        noticeGone: !g.document.getElementById('notice1'),
        dangerIntact: Boolean(g.document.getElementById('danger1')),
        dangerClicked: Boolean(g.__dangerClicked),
      };
    });
    assert.equal(stateAfter.noticeGone, true);
    assert.equal(stateAfter.dangerIntact, true);
    assert.equal(stateAfter.dangerClicked, false);

    await context.close();
  });
});
