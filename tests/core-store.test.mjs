import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as projectExports from '../skills/autoskill/app/autoskill/core/project-exports.mjs';
import * as coreStore from '../skills/autoskill/app/autoskill/core/store.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as fileChanges from '../skills/autoskill/app/autoskill/file-changes.mjs';
import * as files from '../skills/autoskill/app/autoskill/files.mjs';
import * as maintenance from '../skills/autoskill/app/autoskill/maintenance.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as planExecution from '../skills/autoskill/app/autoskill/plan-execution.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runtimeLog from '../skills/autoskill/app/autoskill/runtime-log.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';
import * as win32 from '../skills/autoskill/app/autoskill/win32.mjs';
import { loadWorkbook } from '../skills/autoskill/app/autoskill/xlsx.mjs';

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-core-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  return root;
}

test('win32 koffi bindings verify struct sizes, process handle, NTFS change time, DACL copy, and job objects', () => {
  assert.equal(win32.isProcessAlive(process.pid), true);
  if (!win32.isWindows) return;

  assert.equal(win32.Overlapped.size, process.arch === 'x64' ? 32 : 20);
  assert.equal(win32.FileBasicInfo.size, 40);
  assert.equal(win32.BasicLimits.size, process.arch === 'x64' ? 64 : 48);
  assert.equal(win32.ExtendedLimits.size, process.arch === 'x64' ? 144 : 112);

  const dir = mkdtempSync(join(tmpdir(), 'autoskill-win32-'));
  try {
    const fileA = join(dir, 'a.txt');
    const fileB = join(dir, 'b.txt');
    writeFileSync(fileA, 'alpha', 'utf8');
    writeFileSync(fileB, 'beta', 'utf8');

    const ntfsChange = win32.getNtfsChangeTime(fileA);
    assert.ok(ntfsChange === null || typeof ntfsChange === 'bigint');

    assert.doesNotThrow(() => win32.copyWindowsDacl(fileA, fileB));

    const job = win32.createKillOnCloseJob();
    assert.ok(job);
    win32.closeHandle(job);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file-changes and maintenance gate manage stamps and exclusive access cleanly', () => {
  const root = makeWorkspace();
  try {
    const sample = join(root, 'sample.json');
    writeFileSync(sample, '{"ok":true}', 'utf8');
    const stamp = fileChanges.fileStamp(sample);
    assert.equal(Array.isArray(stamp), true);
    assert.equal(stamp.length, 6);
    assert.equal(stamp[0], sample);
    assert.equal(typeof stamp[1], 'string');

    const seen = [];
    const observed = fileChanges.withObservedFile((path) => seen.push(path), () => fileChanges.fileStamp(sample));
    assert.deepEqual(seen, [sample]);
    assert.equal(Array.isArray(observed), true);
    assert.equal(observed[0], sample);

    assert.doesNotThrow(() => maintenance.check(root));
    const inside = maintenance.exclusive(root, () => {
      assert.doesNotThrow(() => maintenance.check(root));
      return 'done';
    });
    assert.equal(inside, 'done');
    assert.doesNotThrow(() => maintenance.check(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime-log redacts secrets and slices entries per run', () => {
  const root = makeWorkspace();
  try {
    const redacted = runtimeLog.redact({
      password: 'mock-plain-password',
      header: 'Bearer mock-token-123456',
      nested: { token: 'mock_tok_value', safe: 'ok' },
    });
    assert.equal(redacted.password, '[REDACTED]');
    assert.equal(redacted.header, 'Bearer [REDACTED]');
    assert.equal(redacted.nested.token, '[REDACTED]');
    assert.equal(redacted.nested.safe, 'ok');

    runtimeLog.info('runner', '开始执行', { run_id: 'run-001', project_id: 'demo', password: 'mock-leak', root });
    runtimeLog.warn('runner', '其他任务', { run_id: 'run-002', project_id: 'demo', root });

    const runEntries = runtimeLog.sliceForRun('run-001', { root });
    assert.equal(runEntries.length, 1);
    assert.equal(runEntries[0].meta.password, '[REDACTED]');
    assert.equal(runEntries[0].ev, '开始执行');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('database initializes SQLite, migrates legacy JSON projects, and manages secrets', () => {
  const root = makeWorkspace();
  try {
    const legacyDir = join(root, 'projects', 'legacy-shop');
    mkdirSync(join(legacyDir, 'testcases'), { recursive: true });
    writeFileSync(join(legacyDir, 'project.json'), JSON.stringify({
      id: 'legacy-shop',
      name: '旧商城项目',
      url: 'https://shop.example.com',
      kind: 'web',
      created_at: '2026-01-01T00:00:00Z',
    }));
    writeFileSync(join(legacyDir, 'qa-config.json'), JSON.stringify({ base_url: 'https://shop.example.com' }));
    writeFileSync(join(legacyDir, 'auth.json'), JSON.stringify({ mode: 'none' }));
    writeFileSync(join(legacyDir, 'testcases', 'functional-cases.json'), '[]');
    writeFileSync(join(legacyDir, 'testcases', 'api-cases.json'), '[]');

    const listed = projects.listProjects(root);
    assert.ok(listed.some((item) => item.id === 'legacy-shop'));

    secrets.setSecret('SHOP_PASS', 'mock-secret-value', root);
    assert.equal(secrets.getSecret('SHOP_PASS', root), 'mock-secret-value');
    assert.equal(secrets.resolve('${ENV:SHOP_PASS}', root), 'mock-secret-value');
    assert.deepEqual(secrets.names(root), ['SHOP_PASS']);
    secrets.deleteSecret('SHOP_PASS', root);
    assert.deepEqual(secrets.names(root), []);

    database.withConnection((conn) => {
      const ver = conn.prepare('PRAGMA user_version').get().user_version;
      assert.ok(ver >= 3);
    }, { root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('core/store and core/project-exports validate cases, import OpenAPI, and export workbook/report', () => {
  const root = makeWorkspace();
  try {
    projects.createProject('接口测试项目', 'https://api.example.com', 'api', 'api-demo', root);

    assert.equal(coreStore.pointer({ data: { items: [{ id: 42 }] } }, '/data/items/0/id'), 42);
    assert.equal(coreStore.requestUrl({ base_url: 'https://api.example.com' }, { path: '/users' }), 'https://api.example.com/users');
    assert.equal(coreStore.meaningfulSchema({ type: 'object', required: ['id'], properties: { id: { type: 'integer' } } }), true);
    assert.equal(coreStore.meaningfulSchema({}), false);

    const credErr = coreStore.credentialErrors({
      id: 'TC-BAD',
      title: '凭据检查',
      test_data: 'password=plain123',
      extensions: {
        request: {
          headers: { Authorization: 'Bearer mock-secret-token' },
        },
      },
    }, 'TC-BAD');
    assert.ok(credErr.length >= 1);

    const openapi = {
      openapi: '3.0.3',
      info: { title: 'Users API', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/health': {
          get: {
            summary: '健康检查',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const specFile = join(root, 'openapi.json');
    writeFileSync(specFile, JSON.stringify(openapi), 'utf8');
    const projDir = join(root, 'standalone-store');
    coreStore.init(projDir);
    const imported = coreStore.importOpenapi(projDir, specFile);
    assert.ok(imported.length >= 1);

    const exported = projectExports.exportProject(projDir);
    assert.ok(exported.artifacts.includes('output/接口测试用例.xlsx'));
    const wb = loadWorkbook(join(projDir, 'output/接口测试用例.xlsx'));
    assert.ok(wb.sheetnames.length >= 1);

    const reportText = projectExports.reportProject(projDir);
    assert.match(reportText, /# 测试执行报告/);
    assert.equal(existsSync(join(projDir, 'output/测试执行报告.md')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('paths deliveryDir, syncDir, and errorDir resolve env, settings, and caller cwd cleanly', () => {
  const root = makeWorkspace();
  const prevEnv = {
    AUTOSKILL_DELIVERY_DIR: process.env.AUTOSKILL_DELIVERY_DIR,
    AUTOSKILL_SYNC_DIR: process.env.AUTOSKILL_SYNC_DIR,
    AUTOSKILL_ERROR_DIR: process.env.AUTOSKILL_ERROR_DIR,
    AUTOSKILL_HOST: process.env.AUTOSKILL_HOST,
    AUTOSKILL_CALLER_CWD: process.env.AUTOSKILL_CALLER_CWD,
  };
  const restore = (k, v) => {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  };
  try {
    Reflect.deleteProperty(process.env, 'AUTOSKILL_DELIVERY_DIR');
    Reflect.deleteProperty(process.env, 'AUTOSKILL_SYNC_DIR');
    Reflect.deleteProperty(process.env, 'AUTOSKILL_ERROR_DIR');
    process.env.AUTOSKILL_HOST = 'generic';
    process.env.AUTOSKILL_CALLER_CWD = tmpdir();
    assert.equal(paths.deliveryDir(root), null);

    const callerDir = mkdtempSync(join(tmpdir(), 'autoskill-caller-'));
    try {
      process.env.AUTOSKILL_HOST = 'claude';
      process.env.AUTOSKILL_CALLER_CWD = callerDir;
      assert.equal(paths.deliveryDir(root), callerDir);

      process.env.AUTOSKILL_CALLER_CWD = root;
      assert.equal(paths.deliveryDir(root), null);

      process.env.AUTOSKILL_CALLER_CWD = paths.SKILL;
      assert.equal(paths.deliveryDir(root), null);

      writeFileSync(join(paths.localPath(root), 'settings.json'), JSON.stringify({
        delivery_dir: callerDir,
        sync_dir: callerDir,
        error_dir: callerDir,
      }), 'utf8');
      assert.equal(paths.delivery_dir(root), callerDir);
      assert.equal(paths.sync_dir(root), callerDir);
      assert.equal(paths.error_dir(root), callerDir);
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) restore(k, v);
    rmSync(root, { recursive: true, force: true });
  }
});

test('execution-inputs validatePostconditions and buildPlan enforce depends_on on postcondition targets', () => {
  const actionCase = builder.api_case('TC-API-ACT', '创建资源', 'POST', '/items', {
    status: 201,
    json_equals: { '/ok': true },
  });
  actionCase.extensions.postconditions = ['TC-API-CHK'];
  const checkWithoutDep = builder.api_case('TC-API-CHK', '校验资源', 'GET', '/items/1', {
    status: 200,
    json_equals: { '/status': 'ready' },
  });
  assert.throws(
    () => executionInputs.validatePostconditions({ 'TC-API-ACT': actionCase, 'TC-API-CHK': checkWithoutDep }, ['TC-API-ACT']),
    /必须通过 depends_on 依赖该动作/,
  );
  assert.throws(
    () => executionInputs.buildPlan(['TC-API-ACT'], { 'TC-API-ACT': actionCase, 'TC-API-CHK': checkWithoutDep }),
    /必须通过 depends_on 依赖该动作/,
  );

  const checkWithDep = builder.api_case('TC-API-CHK', '校验资源', 'GET', '/items/1', {
    status: 200,
    json_equals: { '/status': 'ready' },
  }, {
    depends_on: ['TC-API-ACT'],
  });
  const plan = executionInputs.buildPlan(['TC-API-ACT'], { 'TC-API-ACT': actionCase, 'TC-API-CHK': checkWithDep });
  assert.deepEqual(plan.map(([id]) => id), ['TC-API-ACT', 'TC-API-CHK']);
});

test('paths.caseSkill aligns with sessionKey and configureHttpEnvironment avoids all:// prefix', () => {
  const root = makeWorkspace();
  const prevNoProxy = process.env.NO_PROXY;
  const prevLowerNoProxy = process.env.no_proxy;
  const prevCaseSkill = process.env.AUTOSKILL_CASE_SKILL;
  try {
    Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    assert.equal(paths.caseSkill(root), join(paths.localPath(root), 'case-plans', 'default', 'autoskill-cases'));

    process.env.no_proxy = '[2001:db8::2]:8443,[::1]';
    process.env.NO_PROXY = process.env.no_proxy;
    paths.configureHttpEnvironment();
    assert.equal(process.env.NO_PROXY.includes('all://'), false);
    assert.ok(process.env.NO_PROXY.includes('[2001:db8::2]:8443'));
    assert.ok(process.env.NO_PROXY.includes('::1'));
  } finally {
    if (prevNoProxy === undefined) Reflect.deleteProperty(process.env, 'NO_PROXY');
    else process.env.NO_PROXY = prevNoProxy;
    if (prevLowerNoProxy === undefined) Reflect.deleteProperty(process.env, 'no_proxy');
    else process.env.no_proxy = prevLowerNoProxy;
    if (prevCaseSkill === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else process.env.AUTOSKILL_CASE_SKILL = prevCaseSkill;
    rmSync(root, { recursive: true, force: true });
  }
});

test('stableJson omits undefined object keys while rejecting undefined values and sync handles case-submit bindings', () => {
  assert.equal(files.stableJson({ b: 2, a: undefined, c: { x: undefined, y: 1 } }), '{"b":2,"c":{"y":1}}');
  assert.throws(() => files.stableJson(undefined), TypeError);
  assert.throws(() => files.stableJson([undefined]), TypeError);
  assert.throws(() => files.stableJson(Number.NaN), TypeError);

  const root = makeWorkspace();
  const prevDelivery = process.env.AUTOSKILL_DELIVERY_DIR;
  try {
    const deliv = join(root, 'delivery');
    mkdirSync(deliv, { recursive: true });
    process.env.AUTOSKILL_DELIVERY_DIR = deliv;
    paths.withWorkspace(root, () => {
      projects.createProject('同步回归', 'http://127.0.0.1:8792', 'ui', 'sync-repro', root);
      const planFile = join(root, 'plan.json');
      writeFileSync(planFile, JSON.stringify([{
        id: 'TC-001',
        module: '购物车',
        title: '测试条目',
        preconditions: '已登录',
        steps: '操作并断言',
        expected: '断言成功',
      }]), 'utf8');
      plan.write('sync-repro', planFile, { root });
      const submitted = builder.ui_case('TC-UI-001', '测试条目', {
        start_url: '/',
        actions: [],
        assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: 'body' }] }],
      }, { module: '购物车' });
      plan.bindExecution('TC-001', 'sync-repro', submitted, null, { sync: false, root });
      const res = plan.sync({ root });
      assert.equal(res.task_id?.startsWith('plan-'), true);
      assert.equal(res.test_report?.status, 'ready');
      assert.equal(planExecution._read({ root }).bindings.length, 1);
    });
  } finally {
    if (prevDelivery === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_DELIVERY_DIR');
    else process.env.AUTOSKILL_DELIVERY_DIR = prevDelivery;
    rmSync(root, { recursive: true, force: true });
  }
});
