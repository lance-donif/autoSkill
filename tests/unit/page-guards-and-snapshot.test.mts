import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import {
  APPLY_PAGE_GUARD_DISMISS_FN,
  DETECT_RELOGIN_GUARD_FN,
  normalizePageGuards,
  resolveEffectivePageGuards,
  type PageGuardApplied,
  type PageGuardRule,
} from '../../skills/autoskill/app/autoskill/page-guards.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { MARK_CLICKABLES_JS } from '../../skills/autoskill/app/autoskill/recorder/dom-discover.mts';
import { filterSnapshotLines, perform as pagePerform, type BlockingOverlay, type ControllerDiagState } from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';
import {
  applyPageGuards,
  perform as replayPerform,
  prepareEntryAndEnter,
} from '../../skills/autoskill/app/autoskill/replay/ui-actions.mts';
import { _runFlow } from '../../skills/autoskill/app/autoskill/replay/ui.mts';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import { StepError, TARGET_AMBIGUOUS, TARGET_OCCLUDED, type UiConfig, type UiDriver, type UiKbContext, type UiLocator, type UiPageLike, type UiStepRow } from '../../skills/autoskill/app/autoskill/replay/ui-locator.mts';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');

interface SnapshotPerformResult {
  origin: string;
  refs: Record<string, { role: string; name: string }>;
  snapshot: string;
  matched_count?: number;
  blocking_overlays?: BlockingOverlay[];
}

interface MockDriverState {
  currentUrl: string;
  gotoCount: number;
  reloadCount: number;
  clickCount: number;
  occludedOnce: boolean;
  evalCalls: Array<{ fn: unknown; arg: unknown }>;
  screenshots: string[];
}

function makeMockDriver(
  initialUrl: string,
  state: MockDriverState,
  onEvaluate: (fn: unknown, arg: unknown) => unknown,
  config?: UiConfig,
): UiDriver {
  const page: UiPageLike = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      state.evalCalls.push({ fn, arg });
      return onEvaluate(fn, arg);
    },
  };
  return {
    config: config ?? null,
    page,
    count: async (_loc: UiLocator | null) => 1,
    visibleCount: async (_loc: UiLocator | null) => 1,
    read: async (_loc: UiLocator | null, what: string) => {
      if (what === 'visible' || what === 'enabled') return true;
      if (what === 'text') return '进入工作台';
      return '';
    },
    act: async (_loc: UiLocator | null, op: string) => {
      if (op === 'click') {
        state.clickCount += 1;
        if (state.occludedOnce) {
          state.occludedOnce = false;
          throw new StepError(TARGET_OCCLUDED, '元素被弹窗遮挡（.layui-layer-dialog）');
        }
      }
    },
    press: async () => undefined,
    image: async () => Buffer.alloc(0),
    goto: async (url: string) => {
      state.gotoCount += 1;
      state.currentUrl = url;
    },
    reload: async () => {
      state.reloadCount += 1;
    },
    url: async () => state.currentUrl,
    title: async () => 'Mock Page',
    screenshot: async (filePath: string) => {
      state.screenshots.push(filePath);
    },
    tabAction: async () => undefined,
    syncTabs: async () => undefined,
    handleDialog: async () => undefined,
    enterFrame: async () => undefined,
    focusHint: async () => null,
  };
}

function makeNoticeRule(overrides: Partial<PageGuardRule> = {}): PageGuardRule {
  return {
    id: 'test-notice',
    name: '测试站公告弹窗',
    kind: 'dismiss_modal',
    enabled: true,
    trigger: 'both',
    url_pattern: '',
    overlay_selector: '.layui-layer-dialog',
    text_match: '测试站点',
    dismiss_selector: '.layui-layer-btn0',
    dismiss_text: '知道了',
    ...overrides,
  };
}

function makeReloginRule(overrides: Partial<PageGuardRule> = {}): PageGuardRule {
  return {
    id: 'session-timeout',
    name: '会话超时重登',
    kind: 'relogin',
    enabled: true,
    trigger: 'on_open',
    url_pattern: '',
    overlay_selector: '',
    text_match: '会话已超时|请重新登录',
    dismiss_selector: '',
    dismiss_text: '',
    ...overrides,
  };
}

void describe('Page guards contract, persistence, snapshot overlay detection & Windows ps1 forwarding', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let browser: Browser | undefined;

  before(async () => {
    const fixture = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/layui-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 9998; }
          .layui-layer-dialog { position: fixed; left: 80px; top: 80px; width: 360px; height: 180px; background: #fff; z-index: 9999; padding: 12px; }
          .layui-layer-btn a { display: inline-block; padding: 6px 14px; background: #1677ff; color: #fff; cursor: pointer; }
        </style></head><body>
          <main><button id="biz-btn">新建订单</button></main>
          <div id="shade" class="layui-layer-shade"></div>
          <div id="notice-modal" class="layui-layer layui-layer-dialog">
            <div class="layui-layer-title">系统公告</div>
            <div class="layui-layer-content">温馨提示：本系统为测试站点，数据会定期重置</div>
            <div class="layui-layer-btn">
              <a id="notice-ack" class="layui-layer-btn0">知道了</a>
            </div>
          </div>
          <script>
            document.getElementById('notice-ack').addEventListener('click', function () {
              document.getElementById('shade')?.remove();
              document.getElementById('notice-modal')?.remove();
              window.__noticeClosed = true;
            });
          </script>
        </body></html>`);
        return;
      }

      if (req.url === '/guard-matrix') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .layui-layer-dialog { position: fixed; width: 300px; height: 120px; background: #fff; border: 1px solid #ccc; z-index: 9999; }
          .layui-layer-btn a { display: inline-block; padding: 4px 10px; }
        </style></head><body>
          <div id="m-notice" class="layui-layer layui-layer-dialog" style="left:20px;top:20px;">
            <div class="layui-layer-title">提示</div>
            <div class="layui-layer-content">温馨提示：本系统为测试站点，数据会定期重置</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="document.getElementById('m-notice').remove();window.__closed=(window.__closed||[]).concat('notice');">知道了</a></div>
          </div>
          <div id="m-danger" class="layui-layer layui-layer-dialog" style="left:360px;top:20px;">
            <div class="layui-layer-title">确认</div>
            <div class="layui-layer-content">确认删除该商品？</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="window.__closed=(window.__closed||[]).concat('danger');">知道了</a></div>
          </div>
          <div id="m-error" class="layui-layer layui-layer-dialog" style="left:20px;top:170px;">
            <div class="layui-layer-title">提示</div>
            <div class="layui-layer-content">操作失败：权限不足</div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="window.__closed=(window.__closed||[]).concat('error');">知道了</a></div>
          </div>
          <div id="m-form" class="layui-layer layui-layer-dialog" style="left:360px;top:170px;">
            <div class="layui-layer-title">提示</div>
            <div class="layui-layer-content">温馨提示：本系统为测试站点 <input id="edit-field" type="text" value="abc" /></div>
            <div class="layui-layer-btn"><a class="layui-layer-btn0" onclick="window.__closed=(window.__closed||[]).concat('form');">知道了</a></div>
          </div>
          <div id="m-skip" class="layui-layer layui-layer-dialog" style="left:20px;top:320px;">
            <div class="layui-layer-title">提示</div>
            <div class="layui-layer-content">温馨提示：本系统为测试站点，等待人工点击</div>
            <div class="layui-layer-btn"><a id="skip-btn" class="layui-layer-btn0" onclick="window.__closed=(window.__closed||[]).concat('skip');">继续访问</a></div>
          </div>
        </body></html>`);
        return;
      }

      if (req.url === '/generic-notice') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .el-dialog { position: fixed; left: 40px; top: 40px; width: 320px; height: 140px; background: #fff; }
        </style></head><body>
          <div id="gen-modal" class="el-dialog" role="dialog" aria-modal="true">
            <h2 class="el-dialog__title">系统公告</h2>
            <div>演示环境每日凌晨维护</div>
            <div class="el-dialog__footer"><button onclick="document.getElementById('gen-modal').remove();window.__genClosed=true;">我知道了</button></div>
          </div>
        </body></html>`);
        return;
      }

      if (req.url === '/relogin-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          .ant-modal { position: fixed; left: 40px; top: 40px; width: 300px; height: 120px; background: #fff; }
        </style></head><body>
          <div class="ant-modal" role="dialog" aria-modal="true">
            <div class="ant-modal-title">登录过期</div>
            <div>会话已超时，请重新登录</div>
            <div class="ant-modal-footer"><button>去登录</button></div>
          </div>
        </body></html>`);
        return;
      }

      if (req.url === '/normal-biz') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>订单列表</h1><button>刷新</button></body></html>');
        return;
      }

      if (req.url === '/layui-iframe-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .layui-layer-iframe { position: fixed; left: 60px; top: 60px; width: 420px; height: 240px; background: #fff; z-index: 9999; padding: 10px; }
          .layui-layer-btn a { display: inline-block; padding: 6px 14px; margin-right: 8px; background: #1677ff; color: #fff; cursor: pointer; }
        </style></head><body>
          <main><button id="open-btn">打开编辑</button></main>
          <div id="iframe-modal" class="layui-layer layui-layer-iframe">
            <div class="layui-layer-title">编辑商品</div>
            <iframe name="edit-frame" src="/normal-biz" style="width:380px;height:120px;border:0;"></iframe>
            <div class="layui-layer-btn">
              <a id="iframe-ok" class="layui-layer-btn0">确定</a>
              <a id="iframe-cancel" class="layui-layer-btn1">取消</a>
            </div>
          </div>
          <script>
            document.getElementById('iframe-ok').addEventListener('click', function () { window.__ok = true; });
            document.getElementById('iframe-cancel').addEventListener('click', function () { window.__cancel = true; });
          </script>
        </body></html>`);
        return;
      }

      if (req.url === '/prefer-top-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .pager { position: fixed; left: 20px; bottom: 20px; padding: 8px; background: #f5f5f5; }
          #top-dlg { position: fixed; right: 20px; top: 20px; width: 260px; height: 120px; background: #fff; border: 1px solid #999; z-index: 9999; padding: 12px; }
        </style></head><body>
          <div class="pager"><button id="bg-ok" style="width:80px;height:32px;">确定</button></div>
          <div id="top-dlg" role="dialog" aria-modal="true">
            <div role="heading">确认操作</div>
            <button id="modal-ok" style="width:80px;height:32px;">确定</button>
          </div>
        </body></html>`);
        return;
      }

      if (req.url === '/delayed-bind.js') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(`
            window.__scriptReady = true;
            var modalOk = document.getElementById('iframe-ok');
            if (modalOk) {
              modalOk.addEventListener('click', function () {
                window.__modalConfirmed = '异步绑定已触发';
              });
            }
            var bgOk = document.getElementById('bg-ok');
            if (bgOk) {
              bgOk.addEventListener('click', function () {
                window.__bgClicked = true;
              });
            }
          `);
        }, 250);
        return;
      }

      if (req.url === '/async-script-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .pager { position: fixed; left: 20px; top: 20px; padding: 8px; background: #f5f5f5; }
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 9998; }
          .layui-layer-iframe { position: fixed; left: 100px; top: 80px; width: 420px; height: 220px; background: #fff; z-index: 9999; padding: 12px; }
          .layui-layer-btn a { display: inline-block; padding: 6px 14px; background: #1677ff; color: #fff; cursor: pointer; }
        </style></head><body>
          <div class="pager"><button id="bg-ok" style="width:80px;height:32px;">确定</button></div>
          <div class="layui-layer-shade"></div>
          <div id="iframe-modal" class="layui-layer layui-layer-iframe">
            <div class="layui-layer-title">编辑商品</div>
            <iframe name="edit-frame" src="/normal-biz" style="width:380px;height:100px;border:0;"></iframe>
            <div class="layui-layer-btn">
              <a id="iframe-ok" class="layui-layer-btn0">确定</a>
            </div>
          </div>
          <script async src="/delayed-bind.js"></script>
        </body></html>`);
        return;
      }

      if (req.url === '/dual-modal-ok') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .pager { position: fixed; left: 20px; top: 20px; padding: 8px; background: #f5f5f5; }
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 9998; }
          .layui-layer-iframe { position: fixed; left: 100px; top: 80px; width: 420px; height: 220px; background: #fff; z-index: 9999; padding: 12px; }
          .layui-layer-btn a { display: inline-block; padding: 6px 14px; margin-right: 8px; background: #1677ff; color: #fff; cursor: pointer; }
        </style></head><body>
          <div class="pager"><button id="bg-ok" style="width:80px;height:32px;">确定</button></div>
          <div class="layui-layer-shade"></div>
          <div id="iframe-modal" class="layui-layer layui-layer-iframe">
            <div class="layui-layer-title">双确定按钮</div>
            <div class="layui-layer-btn">
              <a id="iframe-ok-1" class="layui-layer-btn0">确定</a>
              <a id="iframe-ok-2" class="layui-layer-btn1">确定</a>
            </div>
          </div>
        </body></html>`);
        return;
      }

      if (req.url === '/cascading-hop1.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          window.addEventListener('load', function () {
            setTimeout(function () {
              var s = document.createElement('script');
              s.src = '/cascading-hop2.js';
              document.head.appendChild(s);
            }, 150);
          });
        `);
        return;
      }

      if (req.url === '/cascading-hop2.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(`
          var openBtn = document.getElementById('open-modal-btn');
          if (openBtn) {
            openBtn.addEventListener('click', function () {
              var shade = document.createElement('div');
              shade.className = 'layui-layer-shade';
              var dlg = document.createElement('div');
              dlg.className = 'layui-layer layui-layer-iframe';
              dlg.innerHTML = '<div class="layui-layer-title">新增保障</div>'
                + '<div class="layui-layer-btn"><a id="cascading-ok" class="layui-layer-btn0">确定</a></div>';
              document.body.appendChild(shade);
              document.body.appendChild(dlg);
              document.getElementById('cascading-ok').addEventListener('click', function () {
                window.__cascadingConfirmed = '级联脚本点击成功';
              });
            });
          }
          var bgOk = document.getElementById('bg-ok');
          if (bgOk) {
            bgOk.addEventListener('click', function () {
              window.__bgClicked = true;
            });
          }
        `);
        return;
      }

      if (req.url === '/cascading-script-modal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          body { margin: 0; font-family: sans-serif; }
          .pager { position: fixed; left: 20px; top: 20px; padding: 8px; background: #f5f5f5; }
          .layui-layer-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 9998; }
          .layui-layer-iframe { position: fixed; left: 100px; top: 80px; width: 420px; height: 220px; background: #fff; z-index: 9999; padding: 12px; }
          .layui-layer-btn a { display: inline-block; padding: 6px 14px; background: #1677ff; color: #fff; cursor: pointer; }
        </style></head><body>
          <div class="pager"><button id="bg-ok" style="width:80px;height:32px;">确定</button></div>
          <main style="padding:80px 20px;"><button id="open-modal-btn" style="width:100px;height:32px;">新增保障</button></main>
          <script src="/cascading-hop1.js"></script>
        </body></html>`);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    server = fixture.server;
    baseUrl = fixture.url;

    const envExe = process.env.AUTOSKILL_CHROMIUM;
    let exe: string | null = null;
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

  void it('normalizes valid page guards idempotently with defaults and rejects invalid inputs', () => {
    const raw = [
      {
        kind: 'dismiss_modal',
        text_match: '测试站点',
        dismiss_text: '知道了',
      },
      {
        id: 'relogin_check',
        name: '会话失效检查',
        kind: 'relogin',
        enabled: false,
        url_pattern: '/login',
        text_match: '请重新登录',
      },
    ];
    const once = normalizePageGuards(raw);
    assert.equal(once.length, 2);
    assert.deepEqual(once[0], {
      id: 'guard-1',
      name: 'guard-1',
      kind: 'dismiss_modal',
      enabled: true,
      trigger: 'both',
      url_pattern: '',
      overlay_selector: '',
      text_match: '测试站点',
      dismiss_selector: '',
      dismiss_text: '知道了',
    });
    assert.deepEqual(once[1], {
      id: 'relogin_check',
      name: '会话失效检查',
      kind: 'relogin',
      enabled: false,
      trigger: 'on_open',
      url_pattern: '/login',
      overlay_selector: '',
      text_match: '请重新登录',
      dismiss_selector: '',
      dismiss_text: '',
    });
    assert.deepEqual(normalizePageGuards(once), once);

    // Non-array
    assert.throws(() => normalizePageGuards({}), /规则数组/);
    assert.throws(() => normalizePageGuards('bad'), /规则数组/);
    assert.throws(() => normalizePageGuards(null), /规则数组/);

    // >32 rules
    const tooMany = Array.from({ length: 33 }, (_, i) => ({
      id: `g-${i}`,
      kind: 'dismiss_modal',
      text_match: '公告',
      dismiss_text: '确定',
    }));
    assert.throws(() => normalizePageGuards(tooMany), /32/);

    // Duplicate ID
    assert.throws(() => normalizePageGuards([
      { id: 'dup', kind: 'dismiss_modal', text_match: 'a', dismiss_text: 'ok' },
      { id: 'dup', kind: 'relogin', url_pattern: '/login' },
    ]), /重复/);

    // Invalid id / kind / trigger / enabled
    assert.throws(() => normalizePageGuards([{ id: 'BAD_ID', kind: 'dismiss_modal', text_match: 'a', dismiss_text: 'ok' }]), /标识/);
    assert.throws(() => normalizePageGuards([{ id: 'k1', kind: 'unknown', text_match: 'a', dismiss_text: 'ok' }]), /dismiss_modal|relogin/);
    assert.throws(() => normalizePageGuards([{ id: 't1', kind: 'dismiss_modal', trigger: 'always', text_match: 'a', dismiss_text: 'ok' }]), /trigger/);
    assert.throws(() => normalizePageGuards([{ id: 'e1', kind: 'dismiss_modal', enabled: 'yes', text_match: 'a', dismiss_text: 'ok' }]), /enabled/);

    // >300 chars
    assert.throws(() => normalizePageGuards([
      { id: 'long', kind: 'dismiss_modal', text_match: 'x'.repeat(301), dismiss_text: 'ok' },
    ]), /300/);

    // Missing required fields
    assert.throws(() => normalizePageGuards([{ id: 'm1', kind: 'dismiss_modal', dismiss_text: 'ok' }]), /overlay_selector/);
    assert.throws(() => normalizePageGuards([{ id: 'm2', kind: 'dismiss_modal', text_match: '公告' }]), /dismiss_selector/);
    assert.throws(() => normalizePageGuards([{ id: 'r1', kind: 'relogin' }]), /url_pattern/);
  });

  void it('merges environment page_guards over project config by id and filters disabled rules', () => {
    const projectGuard = makeNoticeRule({ id: 'shared', text_match: '项目级公告', enabled: true });
    const projectOnly = makeNoticeRule({ id: 'proj-only', text_match: '仅项目', enabled: true });
    const projectOff = makeReloginRule({ id: 'disabled-rel', enabled: false });
    const envOverride = makeNoticeRule({ id: 'shared', text_match: '环境级覆写', enabled: true });
    const envDisable = makeNoticeRule({ id: 'proj-only', text_match: '仅项目', enabled: false });
    const envAdded = makeReloginRule({ id: 'env-rel', enabled: true });

    const effective = resolveEffectivePageGuards({
      page_guards: [projectGuard, projectOnly, projectOff],
      _environment: {
        page_guards: [envOverride, envDisable, envAdded],
      },
    });
    assert.equal(effective.length, 2);
    assert.equal(effective.find((r) => r.id === 'shared')?.text_match, '环境级覆写');
    assert.equal(effective.find((r) => r.id === 'env-rel')?.kind, 'relogin');
    assert.equal(effective.find((r) => r.id === 'proj-only'), undefined);
    assert.equal(effective.find((r) => r.id === 'disabled-rel'), undefined);
    assert.deepEqual(resolveEffectivePageGuards(null), []);
    assert.deepEqual(resolveEffectivePageGuards(undefined), []);
  });

  void it('persists, overrides, reads, and clears project & environment page_guards via projects API', async () => {
    await withTempWorkspace((root: string) => {
      const created = projects.createProject('守卫持久化项目', 'https://guard.example.test', '测试', 'guard-proj', root);
      assert.equal(created.id, 'guard-proj');

      const projRules = [makeNoticeRule({ id: 'proj-notice' })];
      const envRules = [makeNoticeRule({ id: 'proj-notice', text_match: '测试环境公告' }), makeReloginRule({ id: 'env-relogin' })];
      const updated = projects.updateProject('guard-proj', {
        page_guards: projRules,
        environments: [
          {
            id: 'staging',
            name: '预发环境',
            base_url: 'https://staging.guard.example.test',
            is_default: true,
            page_guards: envRules,
          },
        ],
        active_environment_id: 'staging',
      }, root);

      assert.deepEqual(updated.page_guards, projRules);
      const envView = updated.environment as { page_guards?: PageGuardRule[] } | null;
      assert.deepEqual(envView?.page_guards, envRules);

      const loaded = projects.getProject('guard-proj', { root });
      assert.deepEqual(loaded.page_guards, projRules);
      assert.deepEqual((loaded.environment as { page_guards?: PageGuardRule[] } | null)?.page_guards, envRules);

      const cleared = projects.updateProject('guard-proj', { page_guards: null }, root);
      assert.deepEqual(cleared.page_guards, []);
      assert.equal(Object.hasOwn(projects.projectDocuments('guard-proj', root).config, 'page_guards'), false);
    });
  });

  void it('marks href-less Layui modal button, returns @ref in snapshot --grep, and exposes blocking_overlays', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/layui-modal`), { waitUntil: 'load' });

    const marked = await page.evaluate(MARK_CLICKABLES_JS);
    assert.ok(Number(marked) >= 1, `expected MARK_CLICKABLES_JS to mark Layui button, got ${String(marked)}`);

    const state: ControllerDiagState = {
      page,
      context,
      dialog: null,
      tabs: new Map([[page, Promise.resolve('tab-1')]]),
    };
    const snap = (await pagePerform(state, { args: ['snapshot', '-i', '--grep', '知道了'] })) as SnapshotPerformResult;
    assert.ok((snap.matched_count ?? 0) >= 1, `expected matched_count >= 1, got ${String(snap.matched_count)}`);
    assert.ok(snap.snapshot.includes('知道了'), `expected snapshot to contain 知道了, got:\n${snap.snapshot}`);
    assert.match(snap.snapshot, /\[ref=e\d+\]/, `expected real ref in snapshot, got:\n${snap.snapshot}`);
    assert.ok(Array.isArray(snap.blocking_overlays) && snap.blocking_overlays.length >= 1, 'expected non-empty blocking_overlays');
    const firstOverlay = snap.blocking_overlays[0];
    assert.ok(firstOverlay);
    assert.ok(firstOverlay.text.includes('测试站点'), `expected overlay text to contain 测试站点, got ${firstOverlay.text}`);
    assert.ok(firstOverlay.buttons.some((b) => b.text.includes('知道了')), `expected overlay button 知道了, got ${JSON.stringify(firstOverlay.buttons)}`);

    await context.close();
  });

  void it('APPLY_PAGE_GUARD_DISMISS_FN dismisses safe notice only and blocks destructive/error/form/skipHints modals', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const targetUrl = toBrowserLoopbackUrl(`${baseUrl}/guard-matrix`);
    await page.goto(targetUrl, { waitUntil: 'load' });

    const rules: PageGuardRule[] = [
      makeNoticeRule({ id: 'dismiss-any-test', text_match: '测试站点', dismiss_text: '知道了' }),
      makeNoticeRule({ id: 'try-danger', text_match: '删除', dismiss_text: '知道了' }),
      makeNoticeRule({ id: 'try-error', text_match: '操作失败', dismiss_text: '知道了' }),
      makeNoticeRule({ id: 'try-skip', text_match: '等待人工点击', dismiss_text: '继续访问' }),
    ];

    const applied = await page.evaluate<PageGuardApplied[], Parameters<typeof APPLY_PAGE_GUARD_DISMISS_FN>[0]>(
      APPLY_PAGE_GUARD_DISMISS_FN,
      {
        rules,
        skipHints: ['继续访问'],
        includeGenericNotice: false,
        phase: 'on_open',
        url: targetUrl,
      },
    );
    assert.equal(applied.length, 1);
    const event = applied[0];
    assert.ok(event);
    assert.equal(event.kind, 'page_guard_dismiss');
    assert.equal(event.guard_id, 'dismiss-any-test');
    assert.equal(event.action, '知道了');
    assert.equal(event.phase, 'on_open');
    assert.equal(event.url, targetUrl);

    const domState = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { getElementById: (id: string) => unknown };
        __closed?: string[];
      };
      return {
        closed: g.__closed ?? [],
        noticeExists: Boolean(g.document.getElementById('m-notice')),
        dangerExists: Boolean(g.document.getElementById('m-danger')),
        errorExists: Boolean(g.document.getElementById('m-error')),
        formExists: Boolean(g.document.getElementById('m-form')),
        skipExists: Boolean(g.document.getElementById('m-skip')),
      };
    });
    assert.deepEqual(domState.closed, ['notice']);
    assert.equal(domState.noticeExists, false);
    assert.equal(domState.dangerExists, true);
    assert.equal(domState.errorExists, true);
    assert.equal(domState.formExists, true);
    assert.equal(domState.skipExists, true);

    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/generic-notice`), { waitUntil: 'load' });
    const genericUrl = toBrowserLoopbackUrl(`${baseUrl}/generic-notice`);
    const genericApplied = await page.evaluate<PageGuardApplied[], Parameters<typeof APPLY_PAGE_GUARD_DISMISS_FN>[0]>(
      APPLY_PAGE_GUARD_DISMISS_FN,
      {
        rules: [],
        skipHints: [],
        includeGenericNotice: true,
        phase: 'on_open',
        url: genericUrl,
      },
    );
    assert.equal(genericApplied.length, 1);
    assert.equal(genericApplied[0]?.kind, 'page_guard_notice');
    assert.equal(genericApplied[0]?.guard_id, 'builtin-notice');
    assert.equal(genericApplied[0]?.action, '我知道了');
    assert.equal(genericApplied[0]?.phase, 'on_open');

    await context.close();
  });

  void it('DETECT_RELOGIN_GUARD_FN identifies custom session-timeout modal without password field or URL redirect', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const rules = [makeReloginRule()];

    const reloginUrl = toBrowserLoopbackUrl(`${baseUrl}/relogin-modal`);
    await page.goto(reloginUrl, { waitUntil: 'load' });
    const hit = await page.evaluate(DETECT_RELOGIN_GUARD_FN, { rules, url: reloginUrl });
    assert.ok(hit);
    assert.equal(hit.kind, 'page_guard_relogin');
    assert.equal(hit.guard_id, 'session-timeout');
    assert.equal(hit.phase, 'session_check');
    assert.equal(hit.url, reloginUrl);

    const normalUrl = toBrowserLoopbackUrl(`${baseUrl}/normal-biz`);
    await page.goto(normalUrl, { waitUntil: 'load' });
    const miss = await page.evaluate(DETECT_RELOGIN_GUARD_FN, { rules, url: normalUrl });
    assert.equal(miss, null);

    await context.close();
  });

  void it('integrates applyPageGuards, prepareEntryAndEnter, perform(on_occluded retry), and _runFlow outcome.guards_applied', async () => {
    const base = 'https://app.example.test';
    const openGuard = makeNoticeRule({ id: 'open-g', trigger: 'on_open' });
    const occludedGuard = makeNoticeRule({ id: 'occ-g', trigger: 'on_occluded' });
    const config: UiConfig = {
      base_url: base,
      allowed_origins: [base],
      timeout_seconds: 5,
      page_guards: [openGuard, occludedGuard],
    };

    // 1. Direct applyPageGuards (two-pass loop stops when second pass returns empty)
    let passCounter = 0;
    const directState: MockDriverState = { currentUrl: `${base}/home`, gotoCount: 0, reloadCount: 0, clickCount: 0, occludedOnce: false, evalCalls: [], screenshots: [] };
    const directDriver = makeMockDriver(`${base}/home`, directState, () => {
      passCounter += 1;
      if (passCounter === 1) {
        return [{
          kind: 'page_guard_dismiss',
          guard_id: 'open-g',
          label: '测试站公告弹窗',
          action: '知道了',
          phase: 'on_open',
          url: `${base}/home`,
        } satisfies PageGuardApplied];
      }
      return [];
    }, config);
    const directApplied = await applyPageGuards(directDriver, config, { phase: 'on_open' });
    assert.equal(directApplied.length, 1);
    assert.equal(directApplied[0]?.guard_id, 'open-g');
    assert.equal(passCounter, 2);

    // 2. prepareEntryAndEnter runs on_open guards and collects guardsApplied
    const prepState: MockDriverState = { currentUrl: `${base}/home`, gotoCount: 0, reloadCount: 0, clickCount: 0, occludedOnce: false, evalCalls: [], screenshots: [] };
    let prepEmitted = false;
    const prepDriver = makeMockDriver(`${base}/home`, prepState, () => {
      if (!prepEmitted) {
        prepEmitted = true;
        return [{
          kind: 'page_guard_dismiss',
          guard_id: 'open-g',
          label: '测试站公告弹窗',
          action: '知道了',
          phase: 'on_open',
          url: `${base}/home`,
        } satisfies PageGuardApplied];
      }
      return [];
    }, config);
    const prepSteps: UiStepRow[] = [];
    const prepGuards: PageGuardApplied[] = [];
    await prepareEntryAndEnter(prepDriver, `${base}/home`, config, prepSteps, 5, {
      keepPage: false,
      stopOnFailedCheck: false,
      entry: null,
      guardsApplied: prepGuards,
    });
    assert.equal(prepGuards.length, 1);
    assert.equal(prepGuards[0]?.phase, 'on_open');

    // 3. replay perform retries once on TARGET_OCCLUDED with on_occluded guard
    const perfState: MockDriverState = { currentUrl: `${base}/home`, gotoCount: 0, reloadCount: 0, clickCount: 0, occludedOnce: true, evalCalls: [], screenshots: [] };
    let perfEmitted = false;
    const perfDriver = makeMockDriver(`${base}/home`, perfState, (_fn, arg) => {
      const payload = arg as { phase?: string } | undefined;
      if (payload?.phase === 'on_occluded' && !perfEmitted) {
        perfEmitted = true;
        return [{
          kind: 'page_guard_dismiss',
          guard_id: 'occ-g',
          label: '测试站公告弹窗',
          action: '知道了',
          phase: 'on_occluded',
          url: `${base}/home`,
        } satisfies PageGuardApplied];
      }
      return [];
    }, config);
    const kbGuards: PageGuardApplied[] = [];
    const kbApplied: Array<{ kind: string; key: string; action: string }> = [];
    const kbContext: UiKbContext = { config, guardsApplied: kbGuards, applied: kbApplied };
    await replayPerform(
      perfDriver,
      { action: 'click', locators: [{ by: 'role', role: 'button', name: '进入工作台' }] },
      base,
      [base],
      5,
      null,
      null,
      kbContext,
    );
    assert.equal(perfState.clickCount, 2, 'expected click to retry exactly once after on_occluded guard');
    assert.equal(kbGuards.length, 1);
    assert.equal(kbGuards[0]?.guard_id, 'occ-g');
    assert.equal(kbApplied.length, 1);

    // 4. _runFlow surfaces outcome.guards_applied and completes target click
    const evidenceDir = mkdtempSync(join(tmpdir(), 'autoskill-guard-flow-'));
    try {
      const flowState: MockDriverState = { currentUrl: `${base}/home`, gotoCount: 0, reloadCount: 0, clickCount: 0, occludedOnce: true, evalCalls: [], screenshots: [] };
      let openDone = false;
      let occDone = false;
      const flowDriver = makeMockDriver(`${base}/home`, flowState, (_fn, arg) => {
        const payload = arg as { phase?: string } | undefined;
        if (payload?.phase === 'on_open' && !openDone) {
          openDone = true;
          return [{
            kind: 'page_guard_dismiss',
            guard_id: 'open-g',
            label: '测试站公告弹窗',
            action: '知道了',
            phase: 'on_open',
            url: `${base}/home`,
          } satisfies PageGuardApplied];
        }
        if (payload?.phase === 'on_occluded' && !occDone) {
          occDone = true;
          return [{
            kind: 'page_guard_dismiss',
            guard_id: 'occ-g',
            label: '测试站公告弹窗',
            action: '知道了',
            phase: 'on_occluded',
            url: `${base}/home`,
          } satisfies PageGuardApplied];
        }
        return [];
      }, config);

      const outcome = await _runFlow(
        flowDriver,
        {
          start_url: `${base}/home`,
          actions: [{ action: 'click', locators: [{ by: 'role', role: 'button', name: '进入工作台' }] }],
        },
        config,
        evidenceDir,
        'flow-guard.png',
      );
      assert.equal(outcome.status, 'Pass', `expected Pass, got ${outcome.status} (${outcome.reason})`);
      assert.ok(Array.isArray(outcome.guards_applied) && outcome.guards_applied.length === 2);
      assert.deepEqual(outcome.guards_applied.map((g) => g.guard_id), ['open-g', 'occ-g']);
      assert.equal(flowState.clickCount, 2);
    } finally {
      rmSync(evidenceDir, { recursive: true, force: true });
    }
  });

  void it('forwards pipe-containing arguments safely through autoskill.ps1 on Windows', (t) => {
    if (process.platform !== 'win32') return t.skip('Windows-only PowerShell forwarding check');
    const psExe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0
      ? 'pwsh'
      : 'powershell';
    const cmd = `& ".\\skills\\autoskill\\autoskill.ps1" --help "账号|密码|请"`;
    const res = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    assert.equal(res.status, 0, `expected exit 0 from ${psExe}, got ${String(res.status)}:\n${combined}`);
    assert.ok(combined.includes('usage: autoskill'), `expected usage output, got:\n${combined}`);
    assert.ok(!combined.includes("'密码' is not recognized"), `unexpected pipe split error:\n${combined}`);
    assert.ok(!combined.includes('不是内部或外部命令'), `unexpected cmd pipe truncation error:\n${combined}`);
  });

  void it('autoskill.ps1 forwards UTF-8 Chinese JSON via PowerShell pipeline without deadlock and supports non-pipe calls', async (t) => {
    if (process.platform !== 'win32') return t.skip('Windows-only PowerShell UTF-8 pipeline check');
    const psExe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0
      ? 'pwsh'
      : 'powershell';
    await withTempWorkspace((root: string) => {
      const env = { ...process.env, AUTOSKILL_WORKSPACE: root, AUTOSKILL_BRIDGE: 'off' };
      // Non-pipe regression call: create project via autoskill.ps1
      const createCmd = `& ".\\skills\\autoskill\\autoskill.ps1" project create --id ps1-pipe-proj --name "管道测试项目" --url "https://pipe.example.test"`;
      const createRes = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', createCmd], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(createRes.status, 0, `non-pipe project create failed (${String(createRes.status)}):\n${createRes.stdout}\n${createRes.stderr}`);

      // Pipeline UTF-8 Chinese JSON round-trip via autoskill.ps1
      const payload = JSON.stringify([
        {
          id: 'cn-notice-1',
          name: '中文公告弹窗守卫',
          kind: 'dismiss_modal',
          enabled: true,
          trigger: 'both',
          overlay_selector: '.layui-layer-dialog',
          text_match: '测试站点数据会定期重置',
          dismiss_selector: '.layui-layer-btn0',
          dismiss_text: '知道了',
        },
      ]);
      const pipeCmd = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); @'
${payload}
'@ | & ".\\skills\\autoskill\\autoskill.ps1" project update ps1-pipe-proj --page-guards -`;
      const pipeRes = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', pipeCmd], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(pipeRes.status, 0, `pipe project update failed (${String(pipeRes.status)}):\n${pipeRes.stdout}\n${pipeRes.stderr}`);
      const loaded = projects.getProject('ps1-pipe-proj', { root });
      const guards = loaded.page_guards as PageGuardRule[];
      assert.equal(guards.length, 1);
      assert.equal(guards[0]?.id, 'cn-notice-1');
      assert.equal(guards[0]?.name, '中文公告弹窗守卫');
      assert.equal(guards[0]?.text_match, '测试站点数据会定期重置');
      assert.equal(guards[0]?.dismiss_text, '知道了');
    });
  });

  void it('PlaywrightDriver settles async scripts on goto/reload, disambiguates occluded bg button behind Layui iframe modal, and still rejects dual unoccluded modal buttons', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const driver = await PlaywrightDriver.attached(page, {
      base_url: baseUrl,
      allowed_origins: [baseUrl],
      timeout_seconds: 5,
      page_load_seconds: 10,
    });

    const okLocator = { by: 'role', role: 'button', name: '确定' };
    await driver.goto(`${baseUrl}/async-script-modal`);
    const readyAfterGoto = await page.evaluate(() => Boolean((globalThis as unknown as { __scriptReady?: boolean }).__scriptReady));
    assert.equal(readyAfterGoto, true, 'expected goto() to wait for async script load');

    const countSingle = await driver.visibleCount(okLocator);
    assert.equal(countSingle, 1, `expected overlay disambiguation visibleCount=1, got ${String(countSingle)}`);

    await driver.act(okLocator, 'click', undefined);
    const clickState = await page.evaluate(() => {
      const g = globalThis as unknown as { __modalConfirmed?: string; __bgClicked?: boolean };
      return { modalConfirmed: g.__modalConfirmed ?? null, bgClicked: Boolean(g.__bgClicked) };
    });
    assert.equal(clickState.modalConfirmed, '异步绑定已触发');
    assert.equal(clickState.bgClicked, false);

    await driver.reload();
    const readyAfterReload = await page.evaluate(() => Boolean((globalThis as unknown as { __scriptReady?: boolean }).__scriptReady));
    assert.equal(readyAfterReload, true, 'expected reload() to wait for async script load');

    // Negative assertion: two unoccluded "确定" buttons inside the same modal must still fail with TARGET_AMBIGUOUS
    await driver.goto(`${baseUrl}/dual-modal-ok`);
    const countDual = await driver.visibleCount(okLocator);
    assert.equal(countDual, 2, `expected bg button dropped and 2 modal buttons left, got ${String(countDual)}`);
    await assert.rejects(
      () => driver.act(okLocator, 'click', undefined),
      (err: unknown) => err instanceof StepError && err.category === TARGET_AMBIGUOUS,
      'expected TARGET_AMBIGUOUS when two unoccluded modal buttons share the same role and name',
    );

    await context.close();
  });

  void it('PlaywrightDriver settles post-load cascading hop2 script injection without wait_visible before clicking role=button:确定', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const driver = await PlaywrightDriver.attached(page, {
      base_url: baseUrl,
      allowed_origins: [baseUrl],
      timeout_seconds: 5,
      page_load_seconds: 10,
    });

    // Pure static page has zero async resource flag -> no networkidle delay
    const tStatic = performance.now();
    await driver.goto(`${baseUrl}/normal-biz`);
    const staticMs = performance.now() - tStatic;
    assert.ok(staticMs < 450, `expected static inline page goto < 450ms (no networkidle penalty), got ${staticMs.toFixed(1)}ms`);

    // Cascading script page: load -> 150ms setTimeout -> hop2.js binds #open-modal-btn
    await driver.goto(`${baseUrl}/cascading-script-modal`);
    await driver.act({ by: 'role', role: 'button', name: '新增保障' }, 'click', undefined);
    await driver.act({ by: 'role', role: 'button', name: '确定' }, 'click', undefined);

    const state = await page.evaluate(() => {
      const g = globalThis as unknown as { __cascadingConfirmed?: string; __bgClicked?: boolean };
      return { confirmed: g.__cascadingConfirmed ?? null, bgClicked: Boolean(g.__bgClicked) };
    });
    assert.equal(state.confirmed, '级联脚本点击成功');
    assert.equal(state.bgClicked, false);

    await context.close();
  });

  void it('filterSnapshotLines supports OR branches, AND within branch, ancestor contextHit, and empty branches', () => {
    const tree = [
      '- document [ref=e1]:',
      '  - region "订单列表" [ref=e2]:',
      '    - row "SO001 待付款" [ref=e3]:',
      '      - button "去付款" [ref=e4]',
      '    - row "SO002 已完成" [ref=e5]:',
      '      - button "去退款审核" [ref=e6]',
      '  - region "会员管理" [ref=e7]:',
      '    - button "新增会员" [ref=e8]',
    ].join('\n');

    // OR across branches
    const orRes = filterSnapshotLines(tree, { grep: '去付款|新增会员' });
    assert.equal(orRes.partial, true);
    assert.equal(orRes.full, false);
    assert.equal(orRes.total_lines, 8);
    assert.equal(orRes.matched_count, 2);
    assert.equal(orRes.grep, '去付款|新增会员');
    assert.ok(orRes.snapshot.includes('去付款'));
    assert.ok(orRes.snapshot.includes('新增会员'));
    assert.ok(!orRes.snapshot.includes('去退款审核'));

    // AND within branch + OR across branches
    const andOrRes = filterSnapshotLines(tree, { grep: 'SO001 待付款|会员 新增' });
    assert.equal(andOrRes.matched_count, 2);
    assert.ok(andOrRes.snapshot.includes('SO001 待付款'));
    assert.ok(andOrRes.snapshot.includes('新增会员'));
    assert.ok(!andOrRes.snapshot.includes('SO002'));

    // Ancestor contextHit inside OR branch
    const ctxRes = filterSnapshotLines(tree, { grep: '订单列表 退款|不存在分支' });
    assert.equal(ctxRes.matched_count, 1);
    assert.ok(ctxRes.snapshot.includes('去退款审核'));

    // Empty / whitespace-only branches handled safely
    const emptyRes = filterSnapshotLines(tree, { grep: '|||   |  ' });
    assert.equal(emptyRes.matched_count, 0);
    assert.equal(emptyRes.snapshot, '');

    const paddedRes = filterSnapshotLines(tree, { grep: ' | 新增会员 | ' });
    assert.equal(paddedRes.matched_count, 1);
    assert.ok(paddedRes.snapshot.includes('新增会员'));
  });

  void it('marks .layui-layer-iframe as role=dialog, exposes 确定/取消 buttons with refs, and detects it in blocking_overlays', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/layui-iframe-modal`), { waitUntil: 'load' });

    const marked = await page.evaluate(MARK_CLICKABLES_JS);
    assert.ok(Number(marked) >= 3, `expected MARK_CLICKABLES_JS to mark iframe dialog + 2 buttons, got ${String(marked)}`);

    const roleInfo = await page.evaluate(() => {
      const doc = (globalThis as unknown as {
        document: { getElementById: (id: string) => { getAttribute: (k: string) => string | null } | null };
      }).document;
      return {
        dialogRole: doc.getElementById('iframe-modal')?.getAttribute('role') ?? null,
        okRole: doc.getElementById('iframe-ok')?.getAttribute('role') ?? null,
        cancelRole: doc.getElementById('iframe-cancel')?.getAttribute('role') ?? null,
      };
    });
    assert.deepEqual(roleInfo, { dialogRole: 'dialog', okRole: 'button', cancelRole: 'button' });

    const state: ControllerDiagState = {
      page,
      context,
      dialog: null,
      tabs: new Map([[page, Promise.resolve('tab-1')]]),
    };
    const snap = (await pagePerform(state, { args: ['snapshot', '-i', '--grep', '确定|取消'] })) as SnapshotPerformResult;
    assert.ok((snap.matched_count ?? 0) >= 2, `expected matched_count >= 2, got ${String(snap.matched_count)}`);
    assert.ok(snap.snapshot.includes('确定'));
    assert.ok(snap.snapshot.includes('取消'));
    assert.match(snap.snapshot, /\[ref=e\d+\]/);
    assert.ok(Array.isArray(snap.blocking_overlays) && snap.blocking_overlays.length >= 1, 'expected non-empty blocking_overlays');
    const overlay = snap.blocking_overlays.find((o) => o.text.includes('编辑商品') || o.selector.includes('iframe'));
    assert.ok(overlay, `expected .layui-layer-iframe overlay in ${JSON.stringify(snap.blocking_overlays)}`);
    assert.ok(overlay.buttons.some((b) => b.text.includes('确定')));
    assert.ok(overlay.buttons.some((b) => b.text.includes('取消')));

    await context.close();
  });

  void it('replay/dom.js target({ preferTop: true }) prefers reachable modal button over reachable background pager button', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const domJsSource = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/replay/dom.js'), 'utf8');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(toBrowserLoopbackUrl(`${baseUrl}/prefer-top-modal`), { waitUntil: 'load' });

    await page.addScriptTag({ content: `globalThis.__domFactory = (${domJsSource});` });
    const hit = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { querySelector: (sel: string) => { id?: string } | null };
        __domFactory: (doc: unknown) => {
          target: (spec: Record<string, unknown>) => { locators: Array<Record<string, unknown>>; mark?: string } | null;
        };
      };
      const doc = g.document;
      const api = g.__domFactory(doc);
      const res = api.target({
        locator: { by: 'role', role: 'button', name: '确定' },
        preferTop: true,
        mark: 'top-check',
      });
      const markedEl = doc.querySelector('[data-autoskill-hit="top-check"]');
      return {
        found: Boolean(res),
        id: markedEl?.id ?? null,
      };
    });

    assert.equal(hit.found, true, 'expected dom.js target() to resolve a button');
    assert.equal(hit.id, 'modal-ok', `expected preferTop to pick #modal-ok over #bg-ok, got ${String(hit.id)}`);

    await context.close();
  });

  void it('preserves iframe context merging in targetedStep/executeCaptchaStep/upload and preferTop option', () => {
    const src = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/recorder/session-actions.mts'), 'utf8');
    assert.ok(
      src.includes('resolveTarget(effectiveRec, effectiveTarget, true, { preferTop: true })'),
      'expected targetedStep to pass { preferTop: true } to resolveTarget',
    );
    assert.ok(
      src.includes('const actionContext = found.context?.length')
      && src.includes('[...(effectiveRec.context ?? []), ...found.context]'),
      'expected targetedStep to merge found.context into actionContext',
    );
    assert.ok(
      src.includes('const pictureContext = picture.context?.length')
      && src.includes('const fieldContext = field.context?.length'),
      'expected executeCaptchaStep to merge picture.context and field.context',
    );
    assert.ok(
      src.includes('const uploadContext = field.context?.length')
      && src.includes('if (uploadContext.length > 0) step.context = structuredClone(uploadContext);'),
      'expected upload branch to merge field.context into uploadContext and step.context',
    );
  });

  void it('cli.mts --help runs cleanly under 1000ms mean and closes cached CDP browsers only when sessionLoaded on non-dashboard commands', () => {
    const cliSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/cli.mts'), 'utf8');
    assert.ok(cliSrc.includes('let sessionLoaded = false;'));
    assert.match(cliSrc, /loadQaCli\s*=\s*lazyModule\(\(\)\s*=>\s*\{[\s\S]*?sessionLoaded\s*=\s*true;[\s\S]*?import\('\.\/qa-cli\.mts'\)/);
    assert.match(cliSrc, /loadSession\s*=\s*lazyModule\(\(\)\s*=>\s*\{[\s\S]*?sessionLoaded\s*=\s*true;[\s\S]*?import\('\.\/recorder\/session\.mts'\)/);
    assert.match(cliSrc, /if\s*\(args\.command\s*!==\s*'dashboard'\s*&&\s*sessionLoaded\)\s*\{[\s\S]*?closeAllCachedCdpBrowsers\(\)/);

    const samples: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      const res = spawnSync(process.execPath, ['skills/autoskill/app/autoskill/main.mts', '--help'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      const elapsed = performance.now() - t0;
      samples.push(elapsed);
      assert.equal(res.status, 0, `run ${i + 1} exited ${String(res.status)}: ${res.stderr}`);
      assert.ok(res.stdout.includes('usage: autoskill'), `run ${i + 1} missing usage header`);
    }
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    assert.ok(avg < 1000, `expected --help cold start mean < 1000ms, got ${avg.toFixed(1)}ms (samples=${samples.map((n) => n.toFixed(1)).join(',')})`);
  });

  void it('replay/dom.js find(text) and find(css :has-text) strip Layui BMP/supplementary PUA icon glyphs', async (t) => {
    if (!browser) return t.skip('Chromium disabled or unavailable');
    const domJsSource = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/replay/dom.js'), 'utf8');
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body>
      <h2 id="target-heading" class="layui-colla-title">操作提示<i class="layui-icon">\uE61A</i></h2>
      <h2 id="decoy-heading" class="layui-colla-title">系统设置<i class="layui-icon">\uE61A</i></h2>
      <h2 id="supp-heading" class="layui-colla-title">保障服务<i class="layui-icon">\uDB80\uDC00</i></h2>
    </body></html>`);

    await page.addScriptTag({ content: `globalThis.__domFactory = (${domJsSource});` });
    const result = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: unknown;
        __domFactory: (doc: unknown) => {
          find: (locator: { by: string; value: string }) => Array<{ id?: string }>;
        };
      };
      const api = g.__domFactory(g.document);
      return {
        textHits: api.find({ by: 'text', value: '操作提示' }).map((el) => el.id ?? ''),
        textWithPuaHits: api.find({ by: 'text', value: '操作提示\uE61A' }).map((el) => el.id ?? ''),
        cssHasTextHits: api.find({ by: 'css', value: 'h2.layui-colla-title:has-text("操作提示")' }).map((el) => el.id ?? ''),
        cssHasTextWithPuaHits: api.find({ by: 'css', value: 'h2.layui-colla-title:has-text("操作提示\uE61A")' }).map((el) => el.id ?? ''),
        suppTextHits: api.find({ by: 'text', value: '保障服务' }).map((el) => el.id ?? ''),
        suppCssHits: api.find({ by: 'css', value: 'h2.layui-colla-title:has-text("保障服务")' }).map((el) => el.id ?? ''),
        missHits: api.find({ by: 'text', value: '不存在标题' }).map((el) => el.id ?? ''),
      };
    });

    assert.deepEqual(result.textHits, ['target-heading']);
    assert.deepEqual(result.textWithPuaHits, ['target-heading']);
    assert.deepEqual(result.cssHasTextHits, ['target-heading']);
    assert.deepEqual(result.cssHasTextWithPuaHits, ['target-heading']);
    assert.deepEqual(result.suppTextHits, ['supp-heading']);
    assert.deepEqual(result.suppCssHits, ['supp-heading']);
    assert.deepEqual(result.missHits, []);

    await context.close();
  });
});
