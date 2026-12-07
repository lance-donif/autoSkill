import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as caseSubmission from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as cliArguments from '../skills/autoskill/app/autoskill/cli-arguments.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import * as ui from '../skills/autoskill/app/autoskill/replay/ui.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as runtimeIdentity from '../skills/autoskill/app/autoskill/runtime-identity.mjs';
import * as runtimeLog from '../skills/autoskill/app/autoskill/runtime-log.mjs';

test('S1: database retries transient SQLITE_READONLY only when total_changes === 0', () => {
  assert.equal(database.isRetryableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 8 }), true);
  assert.equal(database.isRetryableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 264 }), true);
  assert.equal(database.isRetryableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 517 }), true);
  assert.equal(database.isRetryableSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 5 }), false);
  assert.equal(database.isRetryableSqliteError(new Error('readonly')), false);

  const root = mkdtempSync(join(tmpdir(), 'autoskill-s1-retry-'));
  try {
    database.init(root);
    let calls = 0;
    const ok = database.withConnection(() => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('attempt to write a readonly database');
        err.code = 'ERR_SQLITE_ERROR';
        err.errcode = 8;
        err.errstr = 'SQLITE_READONLY';
        throw err;
      }
      return 'recovered';
    }, { root });
    assert.equal(ok, 'recovered');
    assert.equal(calls, 2);

    let writeCalls = 0;
    assert.throws(() => {
      database.withConnection((conn) => {
        writeCalls += 1;
        conn.exec('UPDATE state_revision SET revision = revision + 1 WHERE id = 1');
        const err = new Error('attempt to write a readonly database');
        err.code = 'ERR_SQLITE_ERROR';
        err.errcode = 8;
        throw err;
      }, { root });
    }, /readonly/);
    assert.equal(writeCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S2: case submit preserves project auth.ui_case in candidate and frozen manifest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-s2-auth-'));
  try {
    await paths.withWorkspace(root, async () => {
      database.init(root);
      const pid = projects.create('AuthKeep', 'http://127.0.0.1:8792', '', 'auth-keep', root).id;
      const loginCase = builder.ui_case('TC-UI-001', '用户登录', {
        start_url: '/#/login',
        actions: [{ action: 'click', locators: [{ by: 'testid', value: 'login-submit' }] }],
        assertions: [{ assertion: 'visible', locators: [{ by: 'testid', value: 'nav-user' }], oracle: { source: 'explicit' } }],
      });
      projects.saveCases(pid, [loginCase], { root });
      projects.setAuth(pid, { ui_case: 'TC-UI-001' }, root);

      const noopJobs = { ensureWorker: () => undefined };
      const single = await caseSubmission.submit(pid, {
        title: '查看购物车',
        kind: 'ui',
        start_url: '/#/cart',
        actions: [{ action: 'click', target: 'testid=cart-link' }],
        assertions: [{ assertion: 'visible', target: 'testid=cart-page' }],
      }, { jobs: noopJobs, root });

      const singleTask = candidatePublication.read(single.candidate_id, root);
      assert.deepEqual(singleTask.auth, { ui_case: 'TC-UI-001' });
      assert.ok(single.run_id, `expected run_id, got unpublished: ${JSON.stringify(single.unpublished)}`);
      const singleRun = database.one('SELECT * FROM runs WHERE id = ?', [single.run_id], root);
      const singleManifest = executionInputs.load(singleRun, { root });
      assert.deepEqual(singleManifest.auth, { ui_case: 'TC-UI-001' });

      const batch = await caseSubmission.submit(pid, [{
        title: '查看订单',
        kind: 'ui',
        start_url: '/#/orders',
        actions: [{ action: 'click', target: 'testid=orders-link' }],
        assertions: [{ assertion: 'visible', target: 'testid=orders-page' }],
      }], { jobs: noopJobs, root });

      const batchTask = candidatePublication.read(batch.candidate_id, root);
      assert.deepEqual(batchTask.auth, { ui_case: 'TC-UI-001' });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S2: captcha retry only triggers after reaching captcha step, and ui.classify scrubs details', async () => {
  const err = new Error('TargetClosedError: page crashed at C:\\Users\\mock_user\\chromium.exe https://mock_user:mock_pass@example.com/a?token=mock_abc\nsecond line');
  const [cat, msg] = ui.classify(err);
  assert.equal(cat, ui.ENVIRONMENT);
  assert.ok(msg.startsWith('浏览器执行出错：Error（'));
  assert.equal(msg.includes('C:\\Users\\mock_user'), false);
  assert.equal(msg.includes('mock_user:mock_pass'), false);
  assert.equal(msg.includes('token=mock_abc'), false);
  assert.equal(msg.includes('second line'), false);

  const root = mkdtempSync(join(tmpdir(), 'autoskill-s2-captcha-'));
  try {
    await paths.withWorkspace(root, async () => {
      database.init(root);
      const pid = projects.create('CaptchaRetry', 'http://127.0.0.1:8792', '', 'captcha-retry', root).id;
      const c1 = builder.ui_case('TC-UI-001', '带验证码用例', {
        start_url: '/#/login',
        actions: [
          { action: 'fill', value: 'buyer', locators: [{ by: 'testid', value: 'login-username' }] },
          { action: 'captcha', locators: [{ by: 'testid', value: 'captcha-input' }], image: [{ by: 'testid', value: 'captcha-img' }] },
          { action: 'click', locators: [{ by: 'testid', value: 'login-submit' }] },
        ],
        assertions: [{ assertion: 'visible', locators: [{ by: 'testid', value: 'nav-user' }], oracle: { source: 'explicit' } }],
      });
      projects.saveCases(pid, [c1], { root });
      const run = await runner.create(pid, ['TC-UI-001'], 'playwright');
      const sess = new runner.Session(run, true);
      let resets = 0;
      let calls = 0;
      sess.driver = {
        cancel_requested: () => false,
        reset: () => {
          resets += 1;
          return Promise.resolve();
        },
        goto: () => Promise.resolve(),
        url: () => Promise.resolve('http://127.0.0.1:8792/#/login'),
        count: () => {
          calls += 1;
          return Promise.resolve(0);
        },
        screenshot: () => Promise.resolve(),
      };
      sess.config.timeout_seconds = 0.05;
      const out = await sess.replay(c1);
      assert.equal(out.status, 'Fail');
      assert.equal(resets, 1, 'failure before reaching captcha step must not retry 5 times');
      assert.ok(calls >= 1);

      // Reset failure must return Blocked cleanly instead of throwing
      sess.driver.reset = () => Promise.reject(new Error('browser disconnected at C:\\Users\\secret\\chrome.exe'));
      const blockedOut = await sess.replay(c1);
      assert.equal(blockedOut.status, 'Blocked');
      assert.ok(blockedOut.reason.includes('浏览器重启失败'));
      assert.equal(blockedOut.reason.includes('C:\\Users\\secret'), false);
      await sess.client.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S3: browser leading flags normalize cleanly, safeArgv redacts credentials, and ir rejects drive paths', () => {
  const a1 = cliArguments.parseCommand(['browser', '--no-snapshot', 'fill', '@e2', 'mock-secret']);
  assert.deepEqual(a1.args, ['--no-snapshot', 'fill', '@e2', 'mock-secret']);
  assert.equal('no_snapshot' in a1, false);

  const a2 = cliArguments.parseCommand(['browser', '--no-snapshot', 'batch', '--file', '-']);
  assert.deepEqual(a2.args, ['batch', '--no-snapshot', '--file', '-']);

  const a3 = cliArguments.parseCommand(['browser', 'snapshot', '--delta']);
  assert.deepEqual(a3.args, ['snapshot', '--delta']);

  const a4 = cliArguments.parseCommand(['run', 'shop', '--case', 'TC-UI-001', '--async']);
  assert.equal(a4.async, true);
  assert.throws(() => cliArguments.parseCommand(['login', 'shop', '--async']), /命令参数有误/);

  // P0-2: credential redaction must hold with leading browser flags
  const redacted1 = runtimeLog.safeArgv(['browser', 'fill', '@e2', 'MockBuyerPass!001']);
  assert.equal(redacted1.includes('MockBuyerPass!001'), false);
  const redacted2 = runtimeLog.safeArgv(['browser', '--no-snapshot', 'fill', '@e2', 'MockBuyerPass!001']);
  assert.equal(redacted2.includes('MockBuyerPass!001'), false);
  const redacted3 = runtimeLog.safeArgv(['browser', '--no-snapshot', '--delta', 'type', '@e2', 'MockBuyerPass!001']);
  assert.equal(redacted3.includes('MockBuyerPass!001'), false);

  // Deterministic MSYS/Windows drive path rejection
  assert.throws(() => ir.absolute_url('C:/Users/foo/PortableGit/#/cart', 'http://127.0.0.1:8792'), /MSYS_NO_PATHCONV/);
  assert.throws(() => ir.absolute_url('#C:/Users/foo/PortableGit/cart', 'http://127.0.0.1:8792'), /MSYS_NO_PATHCONV/);
  assert.equal(ir.absolute_url('file:///C:/tmp/page.html', 'http://127.0.0.1:8792'), 'file:///C:/tmp/page.html');
  assert.equal(ir.absolute_url('/#/cart', 'http://127.0.0.1:8792'), 'http://127.0.0.1:8792/#/cart');
});

test('S5: runtime-identity machineId returns stable 64-hex hash', () => {
  const id = runtimeIdentity.machineId();
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(runtimeIdentity.machineId(), id);
});
