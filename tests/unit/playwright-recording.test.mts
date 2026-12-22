import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';

const chromeBin = chrome();

function errText(e: unknown): string {
  const rec = e as { stdout?: string; stderr?: string };
  return `${rec.stdout ?? ''}${rec.stderr ?? ''}`;
}

void describe('Playwright recording CLI', { concurrency: true }, () => {
  void test('Playwright CLI rejects gateway errors, enforces pre-bound --plan at record start, and cold-replays', {
    skip: !chromeBin && '需安装 Chromium', timeout: 240000,
  }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'as-pw-'));
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let available = false;
    const fixture = await startHttpServer((_req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('content-type', 'text/html');
      if (!available) {
        received.resolve();
        release.promise.then(() => { res.writeHead(503); res.end('Service unavailable'); });
        return;
      }
      if (_req.url === '/api/list') {
        res.setHeader('content-type', 'application/json');
        res.end('{"items":[1,2,3]}');
        return;
      }
      if (_req.url?.startsWith('/home')) return res.end('<body><script>if(localStorage.signed) document.body.innerText=123</script>');
      res.end('<script>fetch("/api/list")</script><title>Demo</title><button onclick="localStorage.signed=1;location.href=&quot;/home?temporary=hidden&quot;">Start</button>');
    });
    const url = fixture.url;
    const cli = async (...args: string[]) => {
      t.diagnostic(args.slice(0, 2).join(' '));
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['skills/autoskill/app/autoskill/main.mts', '--session', 'demo', ...args],
        {
          timeout: 45000,
          env: {
            ...process.env,
            AUTOSKILL_CHROMIUM: chromeBin ?? undefined,
            AUTOSKILL_BROWSER: 'system',
            AUTOSKILL_HEADED: '0',
            AUTOSKILL_WORKSPACE: root,
            AUTOSKILL_DELIVERY_DIR: join(root, 'delivery'),
            AUTOSKILL_BRIDGE: 'off',
          },
        },
      );
      return JSON.parse(stdout);
    };
    t.after(async () => {
      release.resolve();
      await cli('record', 'cancel').catch(() => null);
      await fixture.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 6 });
    });
    await cli('project', 'create', '--name', 'offline', '--url', url + '/down');
    const blocked = assert.rejects(cli('record', 'start', 'offline'), (e: unknown) => /HTTP 503/.test(errText(e)));
    const watchdog = setTimeout(release.resolve, 35000);
    try {
      const winner = await Promise.race([
        received.promise.then(() => 'received' as const),
        blocked.then(() => 'blocked' as const),
      ]);
      assert.equal(winner, 'received', 'fixture request should arrive before record start fails');
      assert.equal((await cli('record', 'status')).busy, true);
    } finally {
      clearTimeout(watchdog);
      release.resolve();
      await blocked;
    }
    available = true;
    const start = await cli('record', 'start', 'offline', '--as-login');
    assert.match((await cli('browser', 'snapshot', '--help')).help, /--all/);
    const ref = start.snapshot.match(/button "Start".*ref=(e\d+)/)[1];
    assert.equal((await cli('browser', 'click', '@' + ref)).recorded, 1);
    assert.equal((await cli('check', 'contains', 'body:has-text("123")', '123')).passed, true);
    const design = { module: '登录', preconditions: '访客未登录', steps: ['选择开始进入首页'], expected: '首页显示 123' };
    await assert.rejects(cli('record', 'stop', '--title', 'start', '--design', JSON.stringify(design)), (e: unknown) => /禁止.*--design/.test(errText(e)));
    const result = await cli('record', 'stop', '--title', 'start', '--wait');
    assert.ok(result.api_compile_scope.generated_api_cases > 0);
    assert.equal(result.run_ids.length, 1);
    assert.match(JSON.stringify(result), /published_ids":\["[^"]+"/);

    const file = join(root, 'design.json');
    const title = '登录后首页显示用户编号';
    writeFileSync(file, JSON.stringify({
      features: [{
        id: 'F1', name: '登录后首页编号', module: '首页', controls: ['Start'], kind: 'display',
        scenarios: [{ id: 'S1', type: '正常', name: '已登录用户可见自己的编号' }],
      }],
      cases: [{
        id: 'TC-001', title, scenario: 'S1', module: '首页', preconditions: '演示用户已登录',
        steps: ['刷新首页'], expected: ['页面显示用户编号 123'],
      }],
      out_of_scope: [],
    }));
    await cli('plan', 'write', 'offline', '--file', file);

    // Single open unbound recording session validates both unbound stop rejection and post-hoc `--plan` rejection.
    const resumed = await cli('record', 'start', 'offline');
    assert.equal(resumed.url, url + '/home');
    const close = () => cli('record', 'stop', '--title', '查看首页');
    await cli('browser', 'reload');
    await assert.rejects(close(), (e: unknown) => /POST_HOC_CASE_SELECTION_FORBIDDEN/.test(errText(e)));
    await cli('check', 'contains', 'body', '123');
    await assert.rejects(
      cli('record', 'stop', '--title', title, '--plan', 'TC-001', '--wait'),
      (e: unknown) => /禁止在录制结束时才首次选择用例编号/.test(errText(e)),
    );
    await cli('record', 'cancel');

    // Pre-bound --plan at record start stores plan_case_id/design_hash and record stop --wait reads it directly.
    const boundStart = await cli('record', 'start', 'offline', '--plan', 'TC-001');
    assert.equal(boundStart.planned_case.id, 'TC-001');
    assert.ok(boundStart.planned_case.design_hash);
    await cli('browser', 'reload');
    await cli('check', 'contains', 'body', '123');
    const formalResult = await cli('record', 'stop', '--title', title, '--wait');
    assert.equal(formalResult.detail.cold_replay, true);
    assert.equal(formalResult.detail.evidence_complete, true);
    assert.equal(formalResult.detail.actions_verified, 1);
    assert.equal(formalResult.detail.assertions_passed, 1);

    const report = await cli('report', 'offline', '--full');
    assert.equal(report.scope.complete, true);
    assert.deepEqual(report.scope.incomplete_ids, []);
    assert.equal(report.passed, 2);
    const objects = join(root, 'projects/offline/domain/objects');
    const frozen = join(root, '.local/execution-inputs/objects');
    const shared = readdirSync(objects).filter((name) => existsSync(join(frozen, name)));
    assert.ok(shared.length);
    if (process.platform === 'linux') assert.ok(shared.every((name) => statSync(join(objects, name)).ino === statSync(join(frozen, name)).ino));
  });

  void test('HTTP/2 pseudo-headers stay in capture evidence but never enter API replay headers', async () => {
    const { Compiler } = await import('../../skills/autoskill/app/autoskill/recorder/compile.mts');
    const { validateHeaderName } = await import('node:http');
    const headers = {
      ':authority': 'shop.test', ':path': '/admin', ':scheme': 'https', ':method': 'GET',
      'content-type': 'application/json', 'x-medusa-locale': 'en',
    };
    const replay = Compiler.prototype._businessHeaders.call(
      { scrub: (value: string) => value },
      { method: 'GET', path: '/admin', status: 200, headers },
      new Set(),
    );
    for (const name of Object.keys(replay)) {
      validateHeaderName(name);
    }
    assert.deepEqual(replay, { 'Content-Type': 'application/json', 'X-Medusa-Locale': 'en' });
    assert.equal(headers[':path'], '/admin');
  });

  void test('shop-demo CLI seam: browser captcha auto @eN login, SPA hash landing, and active exploration -> --plan transition', {
    skip: !chromeBin && '需安装 Chromium', timeout: 240000,
  }, async (t) => {
    const shopModPath: string = '../../skills/autoskill/examples/shop-demo/server.mjs';
    const { createShopServer } = (await import(shopModPath)) as {
      createShopServer: (opts: { port: number }) => { server: Server };
    };
    const root = mkdtempSync(join(tmpdir(), 'as-shop-seam-'));
    const { server } = createShopServer({ port: 0 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['skills/autoskill/app/autoskill/main.mts', '--session', 'shop-seam', ...args],
        {
          timeout: 45000,
          env: {
            ...process.env,
            AUTOSKILL_CHROMIUM: chromeBin ?? undefined,
            AUTOSKILL_BROWSER: 'system',
            AUTOSKILL_HEADED: '0',
            AUTOSKILL_WORKSPACE: root,
            AUTOSKILL_DELIVERY_DIR: join(root, 'delivery'),
            AUTOSKILL_BRIDGE: 'off',
          },
        },
      );
      return JSON.parse(stdout);
    };
    t.after(async () => {
      await cli('record', 'cancel').catch(() => null);
      await closeHttpServer(server);
      rmSync(root, { recursive: true, force: true, maxRetries: 6 });
    });

    await cli('project', 'create', '--name', 'shop', '--url', url);
    // 1. Login recording using SKILL.md `browser captcha auto @eN`
    const loginStart = await cli('record', 'start', 'shop', '--as-login');
    const userRef = loginStart.snapshot.match(/textbox "账号".*ref=(e\d+)/)[1];
    const passRef = loginStart.snapshot.match(/textbox "密码".*ref=(e\d+)/)[1];
    const capRef = loginStart.snapshot.match(/textbox "验证码".*ref=(e\d+)/)[1];
    const btnRef = loginStart.snapshot.match(/button "登录".*ref=(e\d+)/)[1];
    await cli('browser', 'fill', `@${userRef}`, 'mock_buyer');
    await cli('browser', 'fill', `@${passRef}`, 'MockBuyerPass!001');
    const capOut = await cli('browser', 'captcha', 'auto', `@${capRef}`);
    assert.match(capOut.recognized, /^[A-Za-z0-9]{4}$/);
    await cli('browser', 'click', `@${btnRef}`);
    assert.equal((await cli('check', 'visible', 'testid=products-page')).passed, true);
    const loginStop = await cli('record', 'stop', '--title', '买家图形验证码登录', '--wait');
    assert.equal(loginStop.detail.cold_replay, true);
    assert.equal(loginStop.detail.evidence_complete, true);

    // 2. Exploratory session (leaving browser open!) -> freeze plan -> direct transition to `record start shop --plan TC-001`
    const exploreStart = await cli('record', 'start', 'shop');
    assert.equal(exploreStart.url, `${url}/#/products`);
    await cli('browser', 'snapshot');

    const designFile = join(root, 'shop-design.json');
    writeFileSync(designFile, JSON.stringify({
      features: [{
        id: 'F-PROD', name: '商品搜索与加购', module: '商品列表', controls: ['账号', '密码', '验证码', '换一张', '登录', '商品列表', '购物车', '结算下单', '我的订单', '退出登录', '搜索商品关键词', '商品分类', '价格排序', '搜索', '重置', '查看详情', '加入购物车', '已缺货'], kind: 'display',
        scenarios: [{ id: 'S-PROD-1', type: '正常', name: '搜索键盘并加入购物车' }],
      }],
      cases: [{
        id: 'TC-001', title: '搜索机械键盘并加入购物车', scenario: 'S-PROD-1', module: '商品列表',
        preconditions: '测试买家已登录进入商品列表',
        steps: ['输入关键词键盘并点击搜索', '点击加入购物车'],
        expected: ['顶部购物车数量变为 1'],
      }],
      out_of_scope: [],
    }));
    await cli('plan', 'write', 'shop', '--file', designFile);

    // Must auto-close unbound exploratory session without deadlock!
    const formalStart = await cli('record', 'start', 'shop', '--plan', 'TC-001');
    assert.equal(formalStart.planned_case.id, 'TC-001');
    assert.equal(formalStart.url, `${url}/#/products`);
    assert.ok(((formalStart.notes || []) as string[]).some((n: string) => /已自动关闭上一轮未绑定的探索会话/.test(n)));
    await cli('browser', 'fill', 'testid=search-input', '键盘');
    await cli('browser', 'click', 'testid=search-btn');
    await cli('browser', 'click', 'testid=add-cart-P-101');
    assert.equal((await cli('check', 'contains', 'testid=toast', '已加入购物车')).passed, true);
    const formalStop = await cli('record', 'stop', '--title', '搜索机械键盘并加入购物车', '--wait');
    assert.equal(formalStop.detail.cold_replay, true);
    assert.equal(formalStop.detail.evidence_complete, true);
    assert.ok(formalStop.detail.actions_verified >= 3);
    assert.equal(formalStop.detail.assertions_passed, 1);
  });
});
