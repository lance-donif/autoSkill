import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { chrome, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import {
  closeScannerBrowser,
  sameOriginOrHttpsUpgrade as scannerSameOriginOrHttpsUpgrade,
  scanUrlsInBrowser,
} from '../../skills/autoskill/app/autoskill/inventory/batch-scanner.mts';
import {
  applyStorageStateToContext,
  attachPageDiag,
  getDiag,
  resolveActionTimeoutMs,
} from '../../skills/autoskill/app/autoskill/recorder/controller.mts';
import { buildDiscoveryScript } from '../../skills/autoskill/app/autoskill/recorder/dom-discover.mts';
import {
  navigationCommands,
  sameOriginOrHttpsUpgrade as navSameOriginOrHttpsUpgrade,
} from '../../skills/autoskill/app/autoskill/recorder/navigation.mts';
import { perform, type ControllerDiagState } from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';
import {
  closeWarmBrowserPool,
  DOM_JS,
  PlaywrightDriver,
} from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as sessions from '../../skills/autoskill/app/autoskill/sessions.mts';

const SCREENSHOT_MASKS = [
  '.secret-token',
  '',
  '   ',
  '.secret-token',
  'input[type=password]',
  '#ssn-field',
  '[data-sensitive="1"]',
];

interface ClonedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  sameSite: string;
}

interface ClonedStorageState {
  cookies: ClonedCookie[];
  _session_storage: Record<string, Record<string, string>>;
}

interface DomLocator {
  by: string;
  value?: string;
  frame_url?: string;
}

interface DomDesc {
  name?: string;
  locators: DomLocator[];
}

interface DomEvalResult {
  goodsDesc: DomDesc;
  roleMatchCount: number;
  navDesc: DomDesc;
  frameDesc: DomDesc;
  modalBtnDesc: DomDesc;
  elInnerDesc: DomDesc;
  topLayer: { title?: string } | null;
}

interface EvalDomApi {
  describe: (el: unknown) => DomDesc;
  find: (spec: { by: string; role: string; name: string }) => unknown[];
  layer: () => { title?: string } | null;
}

interface EvalDomDocument {
  getElementById: (id: string) => { parentElement: unknown } | null;
  querySelector: (selector: string) => unknown;
}

interface DiscoveryControl {
  label: string;
  in_global_nav: boolean;
}

interface DiscoveryDialog {
  label: string;
}

interface DiscoveryResult {
  active_tab: string;
  visible_controls: DiscoveryControl[];
  dialogs: DiscoveryDialog[];
}

interface DiagOutput {
  state_diff?: {
    anomalies?: Array<{ kind: string }>;
    downloads?: Array<{ suggestedFilename: string }>;
  };
}

interface DiagSnapshot {
  anomalies: Array<{ kind: string }>;
  downloads?: Array<{ suggestedFilename: string }>;
}

interface ScanControl {
  label: string;
}

interface ScannedEntry {
  route: string;
  controls: ScanControl[];
}

interface DuplicateTarget {
  resolved_url?: string;
}

interface ScanResult {
  scanned_count: number;
  duplicate_count: number;
  scanned: ScannedEntry[];
  duplicate_targets: DuplicateTarget[];
}

interface MockLocator {
  selectors: string[];
  or: (other?: MockLocator) => MockLocator;
}

interface MockScreenshotOptions {
  path?: string;
  fullPage?: boolean;
  mask?: MockLocator[];
}

interface OccludedErrorLike {
  category?: string;
  message?: string;
  mask_owner?: {
    title?: string;
    buttons?: string[];
  };
}

void describe('External-site resilience: Layui overlays, multi-iframe shells, HTTP->HTTPS & sessionStorage', () => {
  let server: Server;
  let baseUrl: string;
  let browser: Browser | null = null;
  let sharedContext: BrowserContext | null = null;
  let sharedPage: Page | null = null;
  let tempDir: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'autoskill-ext-resilience-'));
    const fixture = await startHttpServer((req, res) => {
      const url = req.url || '/';
      if (url === '/dom-rules') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .layui-layer { position: fixed; top: 80px; left: 80px; width: 320px; height: 180px; background: #fff; z-index: 100; }
          .layadmin-tabsbody-item { display: none; }
          .layadmin-tabsbody-item.layui-show { display: block; }
        </style></head><body>
          <ul class="layui-nav">
            <li class="layui-nav-item activate active is-active layui-this">
              <a id="goods-link" href="/goods"><i class="layui-icon">&#xe618;</i> 商品</a>
            </li>
          </ul>
          <div id="LAY_app_body">
            <div class="layadmin-tabsbody-item">
              <iframe class="layadmin-iframe" src="/frame-hidden"></iframe>
            </div>
            <div class="layadmin-tabsbody-item layui-show">
              <iframe id="coupon-frame" class="layadmin-iframe" src="/admin/coupon/lists.html?page=1" width="600" height="300"></iframe>
            </div>
          </div>
          <div id="el-dialog-12" class="el-dialog"><button id="inner-el-btn">关闭</button></div>
          <div id="layui-layer-shade1" class="layui-layer-shade" style="position:fixed;inset:0;z-index:99;"></div>
          <div id="layui-layer1" class="layui-layer layui-layer-dialog">
            <div class="layui-layer-title">系统提示</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0">确定</a></div>
          </div>
        </body></html>`);
        return;
      }
      if (url === '/frame-hidden') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <p>${'隐藏页签长文本内容 '.repeat(60)}</p>
          <button id="hidden-query-btn">查询</button>
          <button id="hidden-only-btn">隐藏专属</button>
        </body></html>`);
        return;
      }
      if (url.startsWith('/admin/coupon/lists.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h2>优惠券列表</h2>
          <button id="visible-query-btn" onclick="window.__clicked='visible'">查询</button>
        </body></html>`);
        return;
      }
      if (url === '/multi-iframe' || url === '/multi-iframe-alias') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .tab-panel { display: none; }
          .tab-panel.layui-show { display: block; }
          .layui-side { width: 180px; float: left; }
        </style></head><body>
          <div class="layui-header"><a href="/home">顶部导航</a></div>
          <div class="layui-side">
            <ul class="layui-nav">
              <li class="layui-nav-item"><a href="/orders">订单管理</a></li>
            </ul>
          </div>
          <div class="layui-tab">
            <ul class="layui-tab-title">
              <li>首页</li>
              <li class="layui-this">优惠券</li>
            </ul>
          </div>
          <div class="layui-laypage"><a href="/page/2">下一页</a></div>
          <div class="tab-panel"><iframe src="/frame-hidden" width="500" height="240"></iframe></div>
          <div class="tab-panel layui-show"><iframe src="/admin/coupon/lists.html" width="500" height="240"></iframe></div>
        </body></html>`);
        return;
      }
      if (url === '/fixed-table') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .wrap { position: relative; width: 600px; height: 220px; }
          .layui-table-main { position: relative; width: 600px; height: 220px; }
          .main-btn { position: absolute; right: 10px; top: 40px; width: 90px; height: 32px; }
          .layui-table-fixed-r { position: fixed; left: 480px; top: 0; width: 120px; height: 220px; background: #fff; z-index: 20; }
          .fixed-btn { position: absolute; right: 10px; top: 40px; width: 90px; height: 32px; }
        </style></head><body>
          <div class="wrap">
            <div class="layui-table-main">
              <button class="main-btn" id="main-detail" onclick="window.__hit='main'">订单详情</button>
            </div>
            <div class="layui-table-fixed-r">
              <button class="fixed-btn" id="fixed-detail" onclick="window.__hit='fixed'">订单详情</button>
            </div>
          </div>
        </body></html>`);
        return;
      }
      if (url === '/occluded-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; }
          #behind-btn { position: fixed; left: 200px; top: 200px; width: 120px; height: 40px; }
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.3); z-index: 100; }
          .layui-layer { position: fixed; left: 420px; top: 120px; width: 300px; height: 160px; background: #fff; z-index: 101; }
        </style></head><body>
          <button id="behind-btn">新增商品</button>
          <div id="layui-layer-shade1" class="layui-layer-shade"></div>
          <div id="layui-layer1" class="layui-layer layui-layer-dialog">
            <div class="layui-layer-title">登录须知</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0">我知道了</a></div>
          </div>
        </body></html>`);
        return;
      }
      if (url.startsWith('/session-page')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': 'demo_auth=token-ok; Path=/',
        });
        res.end(`<!doctype html><html><body>
          <h1 id="status">session-ready</h1>
          <script>
            if (location.search.includes('seed=1')) {
              sessionStorage.setItem('admin_tab_token', 'ss-secret-42');
            }
          </script>
        </body></html>`);
        return;
      }
      if (url === '/admin/protected') {
        const cookie = String(req.headers.cookie || '');
        if (!cookie.includes('demo_auth=token-ok')) {
          res.writeHead(302, { Location: '/login' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>受保护管理页</h1>
          <div id="ss-echo"></div>
          <button id="create-coupon">新增优惠券</button>
          <script>
            document.getElementById('ss-echo').textContent = sessionStorage.getItem('admin_tab_token') || 'missing';
          </script>
        </body></html>`);
        return;
      }
      if (url === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>登录页</h1><input type="password" name="pwd"></body></html>');
        return;
      }
      if (url === '/blank-octet') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '0',
        });
        res.end();
        return;
      }
      if (url === '/diag-click') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <button id="open-octet" onclick="const f=document.createElement('iframe');f.src='/blank-octet';document.body.appendChild(f);">修改密码</button>
        </body></html>`);
        return;
      }
      if (url === '/masked-form') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>敏感表单页</h1>
          <input type="password" name="pwd" value="top-secret">
          <div class="secret-token">tok_live_123456</div>
          <input id="ssn-field" value="123-45-6789">
          <span data-sensitive="1">4111-1111-1111-1111</span>
        </body></html>`);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    server = fixture.server;
    baseUrl = fixture.url;

    const exe = chrome();
    if (exe) {
      const seedDriver = await PlaywrightDriver.create({ base_url: baseUrl, timeout_seconds: 8 }, true);
      browser = seedDriver.browser;
      await seedDriver.close();
      if (browser) {
        sharedContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        sharedPage = await sharedContext.newPage();
      }
    }
  });

  after(async () => {
    await sharedContext?.close().catch(() => null);
    await closeWarmBrowserPool().catch(() => null);
    await closeScannerBrowser().catch(() => null);
    if (browser?.isConnected?.()) await browser.close().catch(() => null);
    await closeHttpServer(server);
    rmSync(tempDir, { recursive: true, force: true });
  });

  void it('allows HTTP->HTTPS same-host upgrade while blocking cross-origin and HTTPS->HTTP downgrade', () => {
    for (const fn of [navSameOriginOrHttpsUpgrade, scannerSameOriginOrHttpsUpgrade]) {
      assert.equal(fn('https://shop.example.test/admin', 'http://shop.example.test'), true);
      assert.equal(fn('http://shop.example.test/admin', 'http://shop.example.test'), true);
      assert.equal(fn('https://shop.example.test/admin', 'https://shop.example.test'), true);
      assert.equal(fn('http://shop.example.test/admin', 'https://shop.example.test'), false);
      assert.equal(fn('https://other.example.test/admin', 'http://shop.example.test'), false);
    }
  });

  void it('downgrades regular secure:true HTTPS cookies for same-host HTTP hop while preserving __Host-/__Secure- prefixes', () => {
    const raw = {
      cookies: [
        { name: 'PHPSESSID', value: 'sid-1', domain: 'shop.example.test', path: '/', secure: true, sameSite: 'None' },
        { name: '__Host-csrf', value: 'csrf-1', domain: 'shop.example.test', path: '/', secure: true, sameSite: 'Lax' },
      ],
      origins: [{ origin: 'https://shop.example.test', localStorage: [{ name: 'tok', value: 'v1' }] }],
      _session_storage: { 'https://shop.example.test': { tab_id: 't1' } },
    };
    const cloned = sessions.cloneStateForOrigin(raw, 'http://shop.example.test/admin') as unknown as ClonedStorageState;
    const sess = cloned.cookies.find((c) => c.name === 'PHPSESSID');
    const hostCookie = cloned.cookies.find((c) => c.name === '__Host-csrf');
    assert.ok(sess, 'expected PHPSESSID cookie');
    assert.ok(hostCookie, 'expected __Host-csrf cookie');
    assert.equal(sess.secure, false);
    assert.equal(sess.sameSite, 'Lax');
    assert.equal(hostCookie.secure, true);
    const firstOriginal = raw.cookies[0];
    assert.ok(firstOriginal);
    assert.equal(firstOriginal.secure, true, 'original state must not be mutated');
    assert.equal(cloned._session_storage['http://shop.example.test']?.tab_id, 't1');
  });

  void it('respects configured timeout_seconds in controller resolveActionTimeoutMs instead of 10s cap', () => {
    const now = 100_000;
    assert.equal(resolveActionTimeoutMs({ deadline: now + 30_200, timeout_seconds: 25 }, 0, now), 25_000);
    assert.equal(resolveActionTimeoutMs({ deadline: now + 30_200 }, 20_000, now), 20_000);
    assert.equal(resolveActionTimeoutMs({ deadline: now + 22_200 }, 0, now), 22_000);
  });

  void it('hardens replay/dom.js: dynamic IDs, transient classes, PUA stripping, Layui layer & src-first iframe locators', async (t) => {
    if (!browser || !sharedPage) return t.skip('Chromium disabled in fast mode');
    await sharedPage.goto(toBrowserLoopbackUrl(`${baseUrl}/dom-rules`), { waitUntil: 'load' });

    const out = await sharedPage.evaluate((domSrc: string): DomEvalResult => {
      const doc = (globalThis as unknown as { document: EvalDomDocument }).document;
      const api = (new Function(`return (${domSrc})(document);`) as () => EvalDomApi)();
      const goodsLink = doc.getElementById('goods-link');
      const navItem = goodsLink?.parentElement ?? null;
      const couponFrame = doc.getElementById('coupon-frame');
      const modalBtn = doc.querySelector('.layui-layer-btn0');
      const elInner = doc.getElementById('inner-el-btn');
      return {
        goodsDesc: api.describe(goodsLink),
        roleMatchCount: api.find({ by: 'role', role: 'link', name: '商品' }).length,
        navDesc: api.describe(navItem),
        frameDesc: api.describe(couponFrame),
        modalBtnDesc: api.describe(modalBtn),
        elInnerDesc: api.describe(elInner),
        topLayer: api.layer(),
      };
    }, DOM_JS);

    assert.equal(out.goodsDesc.name, '商品');
    assert.equal(out.roleMatchCount, 1);

    const navCss = out.navDesc.locators.find((l) => l.by === 'css')?.value || '';
    for (const cls of ['.layui-show', '.layui-this', '.activate', '.active', '.is-active']) {
      assert.ok(!navCss.includes(cls), `transient class ${cls} leaked into cssPath: ${navCss}`);
    }

    const modalCss = out.modalBtnDesc.locators.find((l) => l.by === 'css')?.value || '';
    assert.ok(!modalCss.includes('#layui-layer1'), `dynamic Layui ID leaked into cssPath: ${modalCss}`);
    const elCss = out.elInnerDesc.locators.find((l) => l.by === 'css')?.value || '';
    assert.ok(!elCss.includes('#el-dialog-12'), `dynamic el-dialog ID leaked into cssPath: ${elCss}`);

    assert.equal(out.topLayer?.title, '系统提示');

    const firstFrameLocator = out.frameDesc.locators[0];
    assert.ok(firstFrameLocator, 'expected first iframe locator');
    assert.equal(firstFrameLocator.by, 'css');
    assert.equal(firstFrameLocator.value, 'iframe[src*="/admin/coupon/lists.html"]');
    assert.ok(String(firstFrameLocator.frame_url || '').includes('/admin/coupon/lists.html'));
    assert.ok(
      !out.frameDesc.locators.some((l) => String(l.value || '').includes(':nth-of-type(')),
      `positional :nth-of-type should be avoided when src identifies iframe: ${JSON.stringify(out.frameDesc.locators)}`,
    );
  });

  void it('filters hidden iframes in PlaywrightDriver._all, resolves fixed-table twins, enriches TARGET_OCCLUDED, and pools warm browsers', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const driver = await PlaywrightDriver.create(
      { base_url: baseUrl, timeout_seconds: 8, screenshot_masks: SCREENSHOT_MASKS },
      true,
    );
    try {
      assert.equal(driver.isPooledBrowser, true, 'warm headless browser pool should be enabled by default');
      await driver.reset();
      const page = driver.page;
      assert.ok(page, 'expected driver.page to be initialized');

      // 1. Visible-first cross-frame fallback skips hidden background tab iframe
      await driver.goto(`${baseUrl}/multi-iframe`);
      await driver.act({ by: 'role', role: 'button', name: '查询' }, 'click', undefined);
      const visibleFrame = page.frames().find((f) => f.url().includes('/admin/coupon/lists.html'));
      assert.ok(visibleFrame, 'expected visible coupon iframe');
      const clickedInVisible = await visibleFrame.evaluate(
        () => (globalThis as unknown as { __clicked?: string }).__clicked,
      );
      assert.equal(clickedInVisible, 'visible');

      // 2. Fixed-table-column twin resolution (both explicit occluded main ID and semantic role)
      await driver.goto(`${baseUrl}/fixed-table`);
      await driver.act({ by: 'css', value: '#main-detail' }, 'click', undefined);
      assert.equal(await page.evaluate(() => (globalThis as unknown as { __hit?: string }).__hit), 'fixed');

      await page.evaluate(() => {
        (globalThis as unknown as { __hit?: string }).__hit = '';
      });
      await driver.act({ by: 'role', role: 'button', name: '订单详情' }, 'click', undefined);
      assert.equal(await page.evaluate(() => (globalThis as unknown as { __hit?: string }).__hit), 'fixed');

      // 3. TARGET_OCCLUDED enriched with maskOwner() modal title & buttons
      await driver.goto(`${baseUrl}/occluded-modal`);
      await assert.rejects(
        () => driver.act({ by: 'css', value: '#behind-btn' }, 'click', undefined, performance.now() + 500),
        (err: unknown) => {
          const occluded = err as OccludedErrorLike;
          assert.equal(occluded.category, 'target_occluded');
          assert.match(String(occluded.message ?? ''), /登录须知/);
          assert.match(String(occluded.message ?? ''), /我知道了/);
          assert.equal(occluded.mask_owner?.title, '登录须知');
          assert.deepEqual(occluded.mask_owner?.buttons, ['我知道了']);
          return true;
        },
      );

      // 4. Real-browser masked screenshot PNG smoke check
      const realOutPath = join(tempDir, 'real-masked.png');
      await driver.goto(`${baseUrl}/masked-form`);
      await driver.screenshot(realOutPath);
      assert.equal(existsSync(realOutPath), true, 'expected screenshot PNG file to exist');
      const pngBytes = readFileSync(realOutPath);
      assert.ok(pngBytes.length > 8, `expected non-empty PNG output, got ${pngBytes.length} bytes`);
      assert.deepEqual(
        [...pngBytes.subarray(0, 8)],
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        'expected valid PNG signature',
      );
    } finally {
      await driver.close();
    }

    // Re-acquiring should reuse the warm headless browser slot cleanly
    const driver2 = await PlaywrightDriver.create({ base_url: baseUrl, timeout_seconds: 8 }, true);
    try {
      assert.equal(driver2.isPooledBrowser, true);
    } finally {
      await driver2.close();
    }
  });

  void it('detects Layui shell/tabs/dialogs and skips hidden background iframes in recorder/dom-discover.mjs', async (t) => {
    if (!browser || !sharedPage) return t.skip('Chromium disabled in fast mode');
    await sharedPage.goto(toBrowserLoopbackUrl(`${baseUrl}/multi-iframe`), { waitUntil: 'load' });
    const disc = await sharedPage.evaluate(buildDiscoveryScript()) as unknown as DiscoveryResult;

    assert.equal(disc.active_tab, '优惠券');
    const labels = disc.visible_controls.map((c) => c.label);
    assert.ok(labels.includes('查询'), 'expected visible iframe button to be discovered');
    assert.ok(!labels.includes('隐藏专属'), 'hidden background tab iframe must be skipped');

    const navCtrl = disc.visible_controls.find((c) => c.label === '订单管理');
    assert.equal(navCtrl?.in_global_nav, true);
    const pageCtrl = disc.visible_controls.find((c) => c.label === '下一页');
    assert.equal(pageCtrl?.in_global_nav, false);

    await sharedPage.goto(toBrowserLoopbackUrl(`${baseUrl}/dom-rules`), { waitUntil: 'load' });
    const modalDisc = await sharedPage.evaluate(buildDiscoveryScript()) as unknown as DiscoveryResult;
    assert.ok(modalDisc.dialogs.some((d) => d.label === '系统提示'));
  });

  void it('captures & restores _session_storage and surfaces diag anomalies in page-actions state_diff', async (t) => {
    if (!browser) return t.skip('Chromium disabled in fast mode');
    const stateFile = join(tempDir, 'saved-state.json');

    const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page1 = await ctx1.newPage();
    const state1: ControllerDiagState = { context: ctx1, page: page1, dialog: null, tabs: new Map() };
    attachPageDiag(state1 as unknown as Parameters<typeof attachPageDiag>[0], page1);
    await page1.goto(toBrowserLoopbackUrl(`${baseUrl}/session-page?seed=1`), { waitUntil: 'load' });
    await perform(state1, { args: ['state', 'save', stateFile] });
    await ctx1.close();

    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      _session_storage?: Record<string, Record<string, string>>;
    };
    assert.ok(saved._session_storage, 'expected _session_storage to be saved');
    const ssOrigins = Object.keys(saved._session_storage);
    const firstOrigin = ssOrigins[0];
    assert.ok(firstOrigin, 'expected at least one sessionStorage origin');
    assert.equal(saved._session_storage[firstOrigin]?.admin_tab_token, 'ss-secret-42');

    // Restore into a fresh context via controller.applyStorageStateToContext
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await applyStorageStateToContext(ctx2, stateFile, { targetUrl: baseUrl });
    const page2 = await ctx2.newPage();
    await page2.goto(toBrowserLoopbackUrl(`${baseUrl}/admin/protected`), { waitUntil: 'load' });
    const echo = await page2.locator('#ss-echo').textContent();
    assert.equal(echo, 'ss-secret-42');

    // Surface non_html_document / zero_byte_document anomalies inside click state_diff
    const state2: ControllerDiagState = { context: ctx2, page: page2, dialog: null, tabs: new Map() };
    const diagState2 = state2 as unknown as Parameters<typeof attachPageDiag>[0];
    state2.getDiag = (opts) => getDiag(diagState2, opts) as Promise<{
      anomalies?: Array<{ kind: string }>;
      downloads?: Array<{ [key: string]: unknown; ts?: number }>;
    }>;
    attachPageDiag(diagState2, page2);
    await page2.goto(toBrowserLoopbackUrl(`${baseUrl}/diag-click`), { waitUntil: 'load' });
    const clickOut = await perform(state2, { args: ['click', '#open-octet'] }) as DiagOutput;
    let diagAfter = await getDiag(diagState2, { recent: 10 }) as unknown as DiagSnapshot;
    const hasOctetAnomaly = () => (clickOut.state_diff?.anomalies?.length || 0) > 0
      || diagAfter.anomalies.some((a) => a.kind === 'non_html_document');
    if (!hasOctetAnomaly()) {
      const deadline = Date.now() + 200;
      while (Date.now() < deadline) {
        await new Promise((resolveDone) => setTimeout(resolveDone, 15));
        diagAfter = await getDiag(diagState2, { recent: 10 }) as unknown as DiagSnapshot;
        if (hasOctetAnomaly()) break;
      }
    }
    assert.ok(hasOctetAnomaly(), 'expected octet-stream iframe anomaly to be tracked');
    // Trigger a second click where an anomaly already arrives synchronously or via getDiag fallback
    const synthState: ControllerDiagState = {
      context: ctx2,
      page: page2,
      dialog: null,
      tabs: new Map(),
      getDiag: async () => ({
        anomalies: [{ kind: 'zero_byte_document', url: `${baseUrl}/blank-octet`, ts: Date.now() }],
        downloads: [{ url: `${baseUrl}/blank-octet`, suggestedFilename: 'password.html', ts: Date.now() }],
      }),
    };
    const openOut = await perform(synthState, { args: ['open', `${baseUrl}/diag-click`] }) as DiagOutput;
    assert.equal(openOut.state_diff?.anomalies?.[0]?.kind, 'zero_byte_document');
    assert.equal(openOut.state_diff?.downloads?.[0]?.suggestedFilename, 'password.html');

    await ctx2.close();
  });

  void it('applies authenticated storageState (with _session_storage) and visible active iframe selection in batch-scanner', async (t) => {
    if (!browser || !sharedPage) return t.skip('Chromium disabled in fast mode');
    const ws = join(tempDir, 'scanner-ws');
    const storageState = {
      cookies: [{ name: 'demo_auth', value: 'token-ok', domain: '127.0.0.1', path: '/', secure: false }],
      origins: [],
      _session_storage: { [baseUrl]: { admin_tab_token: 'ss-secret-42' } },
    };
    const authScan = await scanUrlsInBrowser('ext-demo', [`${baseUrl}/admin/protected`], {
      root: ws,
      baseUrl,
      storageState,
      concurrency: 1,
    }) as unknown as ScanResult;
    assert.equal(authScan.scanned_count, 1);
    const firstAuthScan = authScan.scanned[0];
    assert.ok(firstAuthScan, 'expected first authenticated scan entry');
    assert.equal(firstAuthScan.route, '/admin/protected');
    assert.ok(
      firstAuthScan.controls.some((c) => c.label === '新增优惠券'),
      `expected authenticated control to be scanned, got ${JSON.stringify(firstAuthScan)}`,
    );

    const frameScan = await scanUrlsInBrowser('ext-demo', [`${baseUrl}/multi-iframe`, `${baseUrl}/multi-iframe-alias`], {
      root: ws,
      baseUrl,
      storageState: false,
      concurrency: 2,
    }) as unknown as ScanResult;
    assert.equal(frameScan.scanned_count, 1);
    assert.equal(frameScan.duplicate_count, 1);
    assert.ok(
      String(frameScan.duplicate_targets[0]?.resolved_url || '').endsWith('/admin/coupon/lists.html'),
      `expected visible active iframe URL, got ${JSON.stringify(frameScan.duplicate_targets)}`,
    );
    const firstFrameScan = frameScan.scanned[0];
    assert.ok(firstFrameScan, 'expected first frame scan entry');
    assert.ok(
      !firstFrameScan.controls.some((c) => c.label === '隐藏专属'),
      'hidden background tab controls should not pollute scan',
    );
    await sharedPage.goto(toBrowserLoopbackUrl(`${baseUrl}/diag-click`), { waitUntil: 'load' });
    const nav = navigationCommands(sharedPage, async () => undefined, () => false, { timeoutSeconds: 12 });
    const snap = await nav.exec(['snapshot']);
    assert.ok('data' in snap, 'expected snapshot result with data payload');
    assert.ok(snap.data.snapshot.includes('修改密码'));
    await nav.release();
  });

  void it('combines deduplicated screenshot_masks via .or() into a single mask locator in PlaywrightDriver.screenshot', async () => {
    const locatorCalls: string[] = [];
    let capturedOptions: MockScreenshotOptions | null = null;

    const makeLocator = (selectors: string[]): MockLocator => ({
      selectors,
      or(other?: MockLocator) {
        return makeLocator([...selectors, ...(other?.selectors ?? [])]);
      },
    });

    const fakePage = {
      locator(selector: string): MockLocator {
        locatorCalls.push(selector);
        return makeLocator([selector]);
      },
      async screenshot(options: MockScreenshotOptions): Promise<void> {
        capturedOptions = options;
      },
    };

    const expectedSelectors = [
      'input[type=password]',
      '.secret-token',
      '#ssn-field',
      '[data-sensitive="1"]',
    ];
    const mockOutPath = join(tempDir, 'mock-masked.png');
    await PlaywrightDriver.prototype.screenshot.call(
      { config: { screenshot_masks: SCREENSHOT_MASKS }, page: fakePage, _requirePage: () => fakePage },
      mockOutPath,
    );

    const opts = capturedOptions as MockScreenshotOptions | null;
    assert.ok(opts, 'expected screenshot options to be captured');
    assert.equal(opts.path, mockOutPath);
    assert.equal(opts.fullPage, true);
    assert.ok(Array.isArray(opts.mask), 'expected options.mask to be an array');
    assert.equal(
      opts.mask.length,
      1,
      `expected single combined mask locator to avoid N layout reflows, got ${opts.mask.length}`,
    );
    assert.deepEqual(opts.mask[0]?.selectors, expectedSelectors);
    assert.deepEqual(locatorCalls, expectedSelectors);
  });
});
