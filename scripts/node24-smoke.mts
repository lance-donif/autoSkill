// Smoke-check the complete Node.js 24 runtime stack (CLI, SQLite, IR, XLSX/ZIP, Captcha, HTTP replay, Task reports, Server).
import type { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { withTempDir, writeJson } from './lib/fs-utils.mts';

const [
  { default: packageJson },
  database,
  catalog,
  projects,
  accounts,
  ir,
  builder,
  cli,
  paging,
  locks,
  nativeLocks,
  schedule,
  dataRefs,
  zip,
  xlsx,
  captchaImage,
  runner,
  taskState,
  taskReports,
  bridge,
  platforms,
  serverApp,
  paths,
] = await Promise.all([
  import('../package.json', { with: { type: 'json' } }),
  import('../skills/autoskill/app/autoskill/database.mts'),
  import('../skills/autoskill/app/autoskill/catalog.mts'),
  import('../skills/autoskill/app/autoskill/projects.mts'),
  import('../skills/autoskill/app/autoskill/platform-accounts.mts'),
  import('../skills/autoskill/app/autoskill/replay/ir.mts'),
  import('../skills/autoskill/app/autoskill/builder.mts'),
  import('../skills/autoskill/app/autoskill/cli-arguments.mts'),
  import('../skills/autoskill/app/autoskill/paging.mts'),
  import('../skills/autoskill/app/autoskill/locking.mts'),
  import('../skills/autoskill/app/autoskill/native-locks.mts'),
  import('../skills/autoskill/app/autoskill/schedule-rules.mts'),
  import('../skills/autoskill/app/autoskill/data-refs.mts'),
  import('../skills/autoskill/app/autoskill/zip.mts'),
  import('../skills/autoskill/app/autoskill/xlsx.mts'),
  import('../skills/autoskill/app/autoskill/captcha-image.mts'),
  import('../skills/autoskill/app/autoskill/runner.mts'),
  import('../skills/autoskill/app/autoskill/task-state.mts'),
  import('../skills/autoskill/app/autoskill/task-reports.mts'),
  import('../skills/autoskill/app/autoskill/bridge.mts'),
  import('../skills/autoskill/app/autoskill/platforms.mts'),
  import('../skills/autoskill/app/autoskill/server/app.mts'),
  import('../skills/autoskill/app/autoskill/paths.mts'),
]);

async function smoke() {
  const major = Number(process.versions.node.split('.')[0]);
  assert.equal(major, 24, `需要 Node.js 24，当前是 ${process.version}`);
  assert.equal(packageJson.engines?.node, '>=24');

  const command = cli.parseCommand(['run', 'smoke', '--case', 'TC-SMOKE-001', '--session', 'smoke']);
  assert.equal(command.command, 'run');
  assert.deepEqual(command.cases, ['TC-SMOKE-001']);
  assert.equal(command.session, 'smoke');

  const apiCase = builder.api_case('TC-SMOKE-001', '健康检查', 'GET', '/health', {
    status: 200,
    json_equals: { '/ok': true },
  }, { module: '服务健康检查' });
  assert.equal(apiCase.schema_version, '1.1.0');
  assert.equal(apiCase.kind, 'api');
  assert.equal(ir.is_replayable(apiCase), true);

  const page = paging.select([{ id: 'a' }, { id: 'b' }], {
    contentRevision: paging.revision([{ id: 'a' }, { id: 'b' }]),
    query: { project: 'smoke' },
    limit: 1,
  });
  assert.deepEqual(page.selected, [{ id: 'a' }]);
  assert.equal(page.page.has_more, true);

  const now = Date.now();
  assert.ok(schedule.nextDue({ kind: 'interval', minutes: 5 }, now, now) > now);

  // Verify ZIP/XLSX round-trip
  const packed = zip.packZip([{ name: 'hello.txt', data: Buffer.from('node24', 'utf8') }], { deterministic: true });
  const z = zip.openZip(packed);
  assert.equal(z.read('hello.txt').toString('utf8'), 'node24');
  z.close();
  const wb = new xlsx.Workbook();
  const activeSheet = wb.active;
  assert.ok(activeSheet);
  activeSheet.title = 'Smoke';
  activeSheet.append(['ID', 'Title']);
  activeSheet.append(['TC-1', '=literal']);
  const wbBuf = wb.toBuffer({ deterministic: true });
  const wb2 = xlsx.loadWorkbook(wbBuf);
  assert.equal(wb2.getSheet('Smoke').cell(2, 2).value, '=literal');

  // Verify captcha preprocessing & platform check
  const otsu = captchaImage.multiOtsuThree(captchaImage.histogram256(new Uint8Array([10, 20, 120, 130, 240, 250])));
  assert.ok(otsu && Number.isInteger(otsu.t1) && Number.isInteger(otsu.t2));
  const pkgStatus = platforms.checkPackages();
  assert.equal(Object.values(pkgStatus).every(Boolean), true);

  await withTempDir('autoskill-node24-smoke-', async (root: string) => {
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  const mockSite = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((done) => { mockSite.listen(0, '127.0.0.1', done); });
  const siteAddr = mockSite.address();
  assert.ok(siteAddr && typeof siteAddr !== 'string');
  const sitePort = siteAddr.port;
  try {
    process.env.AUTOSKILL_WORKSPACE = root;
    const project = join(root, 'projects', 'smoke');
    mkdirSync(join(project, 'testcases'), { recursive: true });
    mkdirSync(join(project, 'knowledge'), { recursive: true });
    writeJson(join(project, 'project.json'), {
      id: 'smoke',
      name: 'Node 24 Smoke',
      category: '',
      start_url: `http://127.0.0.1:${sitePort}`,
      schema_version: '1.1.0',
      created_at: new Date().toISOString(),
    });
    writeJson(join(project, 'qa-config.json'), {
      mode: 'auto',
      execution_authorized: true,
      base_url: `http://127.0.0.1:${sitePort}`,
      allowed_origins: [`http://127.0.0.1:${sitePort}`],
      approvals: [],
      timeout_seconds: 20,
      cleanup_status: '未执行；未创建数据',
    });
    writeJson(join(project, 'auth.json'), {});
    writeJson(join(project, 'testcases', 'functional-cases.json'), []);
    writeJson(join(project, 'testcases', 'api-cases.json'), [apiCase]);
    writeJson(join(project, 'deleted-case-ids.json'), []);
    mkdirSync(join(root, '.local'), { recursive: true });
    writeJson(join(root, '.local', 'platform-accounts.json'), { schema: 1, platforms: {}, accounts: {} });

    database.init(root);
    assert.equal(database.one('PRAGMA user_version', [], root)?.user_version, 3);
    assert.equal(database.withConnection((connection: DatabaseSync) => catalog.listCases(connection, 'smoke'), { root }).length, 1);

    const account = accounts.upsertAccount('smoke-account', {
      username: 'mock_user',
      password: 'mock-password-001',
      label: 'Smoke account',
    }, root);
    assert.equal(account.id, 'smoke-account');
    const info = projects.getProject('smoke', { root }) as { cases: { total: number; api: number }; account: unknown };
    assert.equal(info.cases.total, 1);
    assert.equal(info.cases.api, 1);
    assert.equal(info.account, null);
    assert.equal(dataRefs.store(join(root, 'projects', 'smoke', 'project.json'), root), 'projects/smoke/project.json');

    const lockFile = join(root, '.local', 'smoke.lock');
    const release = nativeLocks.tryLock(lockFile, true);
    assert.equal(typeof release, 'function');
    assert.equal(nativeLocks.tryLock(lockFile, false), null);
    release?.();
    locks.withNamedLock('smoke', 'quick', () => true, root);

    // Replay API run + task-state + task-report + bridge check
    const run = await runner.create('smoke', ['TC-SMOKE-001']);
    const done = await runner.execute(run.id);
    assert.equal(done.status, 'Pass');
    assert.equal(taskState.run(done).outcome, 'pass');
    assert.equal((taskReports.get(`run_${run.id}`) as { status?: string }).status, 'ready');
    assert.throws(() => bridge.check(['dashboard']), /dashboard/);

    // HTTP server readiness check
    let app: ReturnType<typeof serverApp.createApp>;
    const srv = createServer((req, res) => {
      paths.withWorkspace(root, () => {
        void app.handle(req, res);
      });
    });
    await new Promise<void>((r) => { srv.listen(0, '127.0.0.1', r); });
    const srvAddr = srv.address();
    assert.ok(srvAddr && typeof srvAddr !== 'string');
    const port = srvAddr.port;
    app = serverApp.createApp(port, { startWorker: false });
    const lifespan = app.lifespan as (instance?: unknown) => Promise<() => Promise<void>>;
    const teardown = await paths.withWorkspace(root, () => lifespan(app));
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/status`);
      assert.equal(resp.status, 200);
      const statusJson = (await resp.json()) as { runtime?: { bundled?: unknown } };
      assert.equal(statusJson.runtime?.bundled !== undefined, true);
    } finally {
      await new Promise<void>((r) => {
        srv.close(() => r());
        srv.closeIdleConnections?.();
      });
      await paths.withWorkspace(root, () => teardown());
    }
  } finally {
    await new Promise<void>((r) => { mockSite.close(() => r()); });
    if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWs;
    }
  }
  });

  return {
    ok: true,
    node: process.version,
    checks: [
      'package-engine', 'cli-grammar', 'ir-builder', 'paging', 'schedule', 'xlsx-zip',
      'captcha-image', 'platforms', 'sqlite-v3', 'project-catalog', 'account-catalog',
      'data-refs', 'native-lock', 'api-replay', 'task-state-reports', 'bridge-guard', 'http-server',
    ],
  };
}

try {
  process.stdout.write(JSON.stringify(await smoke()) + '\n');
} catch (error: unknown) {
  process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n');
  process.exitCode = 1;
}
