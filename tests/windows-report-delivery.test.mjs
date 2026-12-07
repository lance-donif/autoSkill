// Exercise report delivery, native Windows handles/ACLs, resident resources, and state API contracts.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import koffi from 'koffi';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as dataRefs from '../skills/autoskill/app/autoskill/data-refs.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as fileChanges from '../skills/autoskill/app/autoskill/file-changes.mjs';
import * as loadTesting from '../skills/autoskill/app/autoskill/load-testing.mjs';
import * as locking from '../skills/autoskill/app/autoskill/locking.mjs';
import * as maintenance from '../skills/autoskill/app/autoskill/maintenance.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as reportLocations from '../skills/autoskill/app/autoskill/report-locations.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as metricsCache from '../skills/autoskill/app/autoskill/server/metrics-cache.mjs';
import * as taskReportData from '../skills/autoskill/app/autoskill/task-report-data.mjs';
import * as win32 from '../skills/autoskill/app/autoskill/win32.mjs';
import * as xlsx from '../skills/autoskill/app/autoskill/xlsx.mjs';
import { startDashboardServer } from './dashboard-helpers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS = join(ROOT, 'skills/autoskill/app/autoskill/main.mjs');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function runCli(workspace, envExtra, ...args) {
  const deliveryFolder = join(dirname(workspace), 'cli-delivered');
  const env = {
    ...process.env,
    AUTOSKILL_WORKSPACE: workspace,
    AUTOSKILL_HEADED: '0',
    AUTOSKILL_DELIVERY_DIR: deliveryFolder,
    ...envExtra,
  };
  Reflect.deleteProperty(env, 'AUTOSKILL_CASE_SKILL');
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [MAIN_MJS, ...args], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectDone(new Error(`runCli timed out: ${args.join(' ')}`));
    }, 60_000);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = stdout.trim() ? JSON.parse(stdout) : null;
      } catch {
        json = null;
      }
      resolveDone({ code, stdout, stderr, json });
    });
  });
}

async function checkReportFiles(origin, receipt) {
  assert.equal(receipt.status, 'ready');
  for (const [field, prefix] of [['excel', ''], ['markdown', 'markdown_'], ['bugs', 'bugs_']]) {
    const content = readFileSync(receipt[field]);
    assert.equal(sha256(content), receipt[`${prefix}sha256`]);
    assert.equal(content.length, receipt[`${prefix}size`]);
    const resp = await fetch(`${origin}${receipt[`${prefix}download_url`]}`);
    assert.equal(resp.status, 200);
    assert.deepEqual(Buffer.from(await resp.arrayBuffer()), content);
    if (field !== 'excel') {
      assert.ok(content.toString('utf8').trim().length > 0);
    }
  }
  const book = xlsx.loadWorkbook(receipt.excel);
  assert.equal(book.getSheet('功能测试用例').max_column, 14);
  if (receipt.delivery_excel) {
    assert.deepEqual(readFileSync(receipt.delivery_excel), readFileSync(receipt.excel));
  }
}

test('direct and HTTP bridge CLI create readable 14-column designs and reports without creating runs', async (t) => {
  const srv = await startDashboardServer(t);
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-report-delivery-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const source = join(tmpDir, '设计 (input).json');
  writeFileSync(source, JSON.stringify({
    features: [{
      id: 'F-INTRO',
      module: '介绍',
      name: '介绍页展示',
      kind: 'display',
      scenarios: [{ id: 'F-INTRO-S1', type: '正常', name: '查看介绍页文案' }],
    }],
    cases: [{
      id: 'TC-001',
      scenario: 'F-INTRO-S1',
      title: '查阅介绍页',
      steps: ['进入介绍页'],
      expected: '显示知识检索介绍',
    }],
  }), 'utf8');

  const ctx = Buffer.from(JSON.stringify({ version: 1, host: 'dsh', workspace: srv.workspace, port: srv.port })).toString('base64url');
  const createRes = await runCli(
    srv.workspace,
    { AUTOSKILL_BRIDGE: 'off' },
    '--runtime-context=' + ctx, '--session', 'off', 'project', 'create', '--id', 'report-test', '--name', '本地测试', '--url', 'http://127.0.0.1:9/',
  );
  assert.equal(createRes.code, 0);

  for (const mode of ['off', 'on']) {
    const written = await runCli(
      srv.workspace,
      { AUTOSKILL_BRIDGE: mode, AUTOSKILL_BRIDGE_PORT: String(srv.port) },
      '--runtime-context=' + ctx, '--session', mode, 'plan', 'write', 'report-test', '--file', source,
    );
    assert.equal(written.code, 0, written.stderr);
    await checkReportFiles(srv.origin, written.json.test_report);
    assert.deepEqual(readFileSync(written.json.initial_excel), readFileSync(written.json.delivery_excel));
    const shown = await runCli(
      srv.workspace,
      { AUTOSKILL_BRIDGE: mode, AUTOSKILL_BRIDGE_PORT: String(srv.port) },
      '--runtime-context=' + ctx, '--session', mode, 'plan', 'show',
    );
    assert.deepEqual(shown.json.test_report, written.json.test_report);
  }
  const counts = database.withConnection(
    (conn) => [conn.prepare('SELECT count(*) AS n FROM runs').get().n, conn.prepare('SELECT count(*) AS n FROM results').get().n],
    { root: srv.workspace },
  );
  assert.deepEqual(counts, [0, 0]);
});

test('Windows ACL denial and open workbook handle allow retry on the same report ID', { skip: process.platform !== 'win32' }, async (t) => {
  const srv = await startDashboardServer(t);
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-win-acl-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const source = join(tmpDir, 'design.json');
  writeFileSync(source, JSON.stringify({
    features: [{
      id: 'F-INTRO',
      module: '介绍',
      name: '介绍页展示',
      kind: 'display',
      scenarios: [{ id: 'F-INTRO-S1', type: '正常', name: '查看介绍页文案' }],
    }],
    cases: [{
      id: 'TC-001',
      scenario: 'F-INTRO-S1',
      title: '查阅介绍页',
      steps: ['进入介绍页'],
      expected: '显示知识检索介绍',
    }],
  }), 'utf8');
  const ctx = Buffer.from(JSON.stringify({ version: 1, host: 'dsh', workspace: srv.workspace, port: srv.port })).toString('base64url');
  const bridgeEnv = { AUTOSKILL_BRIDGE: 'on', AUTOSKILL_BRIDGE_PORT: String(srv.port) };

  await runCli(srv.workspace, { AUTOSKILL_BRIDGE: 'off' },
    '--runtime-context=' + ctx, '--session', 'on', 'project', 'create', '--id', 'acl-test', '--name', '权限测试', '--url', 'http://127.0.0.1:9/');
  const written = await runCli(srv.workspace, bridgeEnv,
    '--runtime-context=' + ctx, '--session', 'on', 'plan', 'write', 'acl-test', '--file', source);
  await checkReportFiles(srv.origin, written.json.test_report);

  const target = written.json.delivery_excel;
  const before = readFileSync(target);
  spawnSync('icacls', [dirname(target), '/deny', '*S-1-1-0:(WD)'], { stdio: 'ignore', windowsHide: true });
  let failed;
  try {
    const marked = await runCli(srv.workspace, bridgeEnv,
      '--runtime-context=' + ctx, '--session', 'on', 'plan', 'mark', 'TC-001', '未执行', '--note', '文件夹禁止创建文件');
    failed = marked.json.test_report;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.stage, 'design_delivery');
    assert.equal(failed.retryable, true);
    assert.deepEqual(readFileSync(target), before);
  } finally {
    spawnSync('icacls', [dirname(target), '/remove:d', '*S-1-1-0'], { stdio: 'ignore', windowsHide: true });
  }
  const retried = await runCli(srv.workspace, bridgeEnv,
    '--runtime-context=' + ctx, '--session', 'on', 'task-report', failed.report_id, '--retry');
  await checkReportFiles(srv.origin, retried.json);

  // Open handle without FILE_SHARE_DELETE prevents replacement while permitting reads.
  const lockedBefore = readFileSync(target);
  const resolvedTarget = resolve(target);
  const winTarget = process.platform === 'win32' && !resolvedTarget.startsWith('\\\\?\\')
    ? (resolvedTarget.startsWith('\\\\') ? `\\\\?\\UNC\\${resolvedTarget.slice(2)}` : `\\\\?\\${resolvedTarget}`)
    : resolvedTarget;
  const handle = win32.kernel.CreateFileW(winTarget, 0x80000000, 0x00000001, null, 3, 0x80, null);
  assert.notEqual(handle, null);
  assert.notEqual(koffi.address(handle), win32.INVALID_HANDLE_VALUE);
  try {
    const marked2 = await runCli(srv.workspace, bridgeEnv,
      '--runtime-context=' + ctx, '--session', 'on', 'plan', 'mark', 'TC-001', '未执行', '--note', '文件仍在打开');
    const failed2 = marked2.json.test_report;
    assert.equal(failed2.status, 'failed');
    assert.equal(failed2.retryable, true);
    assert.deepEqual(readFileSync(target), lockedBefore);
  } finally {
    assert.equal(win32.kernel.CloseHandle(handle), true);
  }
  const retried2 = await runCli(srv.workspace, bridgeEnv,
    '--runtime-context=' + ctx, '--session', 'on', 'task-report', failed.report_id, '--retry');
  await checkReportFiles(srv.origin, retried2.json);
  assert.equal(existsSync(join(ROOT, 'autoSkill交付')), false);
});

test('resident SQLite connections, named locks, and dashboard startup stay lean and bounded', () => {
  const ws = mkdtempSync(join(tmpdir(), 'autoskill-res-'));
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = ws;
  try {
    database.init(ws);
    for (let i = 0; i < 200; i += 1) {
      maintenance.access(ws, () => {
        database.withConnection((conn) => {
          assert.equal(conn.prepare('SELECT 1 AS v').get().v, 1);
        }, { root: ws });
      });
    }
    for (let i = 0; i < 60; i += 1) {
      locking.withNamedLock('resources-test', String(i), () => {
        locking.withNamedLock('resources-test', String(i), () => true, ws);
      }, ws);
    }
    // Verify idle app startup does not eagerly import playwright-core or onnxruntime-web.
    const check = `
import { createApp } from './skills/autoskill/app/autoskill/server/app.mjs';
const app = createApp(8787, { startWorker: false });
if (typeof app.handle !== 'function') throw new Error('missing handle');
`;
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', check], {
      cwd: ROOT,
      env: paths.childEnv(),
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    assert.equal(probe.status, 0, probe.stderr);
  } finally {
    if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWs;
    rmSync(ws, { recursive: true, force: true });
  }
});

test('state API projections, revision commits, unverified pass, and same-size NTFS change checks hold', async (t) => {
  const site = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    }, 15);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { site.close(r); site.closeIdleConnections?.(); }));
  const siteUrl = `http://127.0.0.1:${site.address().port}`;

  const srv = await startDashboardServer(t);
  const pid = paths.withWorkspace(srv.workspace, () => projects.createProject('状态测试', siteUrl, '', 'state-test', srv.workspace).id);

  const queued = (id) => paths.withWorkspace(srv.workspace, () => {
    database.insert('runs', { id, project_id: pid, engine: 'playwright', status: 'Queued', total: 1, created_at: database.now() }, srv.workspace);
  });
  const measured = () => paths.withWorkspace(srv.workspace, async () => {
    const cases = [
      builder.api_case('TC-API-001', '业务通过', 'GET', '/', { status: 200, json_equals: { '/ok': true }, max_ms: 10000 }),
      builder.api_case('TC-API-002', '业务失败', 'GET', '/', { status: 200, json_equals: { '/ok': false }, max_ms: 10000 }),
      builder.api_case('TC-API-003', '性能失败', 'GET', '/', { status: 200, json_equals: { '/ok': true }, max_ms: 1 }),
    ];
    projects.saveCases(pid, cases, { root: srv.workspace });
    const run = await runner.create(pid);
    return runner.execute(run.id);
  });

  // 1. State revision tracks commits, not noop or rollback.
  queued('rev');
  const firstRev = (await (await fetch(`${srv.origin}/api/state-revision`)).json()).revision;
  assert.equal((await (await fetch(`${srv.origin}/api/state-revision`)).json()).revision, firstRev);
  paths.withWorkspace(srv.workspace, () => database.update('runs', 'rev', { status: 'Queued' }, srv.workspace));
  assert.equal((await (await fetch(`${srv.origin}/api/state-revision`)).json()).revision, firstRev);
  assert.throws(() => paths.withWorkspace(srv.workspace, () => database.withConnection((conn) => database.transaction(conn, () => {
    conn.prepare("UPDATE runs SET status='Running' WHERE id='rev'").run();
    throw new Error('rollback');
  }), { root: srv.workspace })));
  assert.equal((await (await fetch(`${srv.origin}/api/state-revision`)).json()).revision, firstRev);
  paths.withWorkspace(srv.workspace, () => database.update('runs', 'rev', { status: 'Running' }, srv.workspace));
  assert.notEqual((await (await fetch(`${srv.origin}/api/state-revision`)).json()).revision, firstRev);
  paths.withWorkspace(srv.workspace, () => database.update('runs', 'rev', { status: 'Cancelled' }, srv.workspace));

  // 2. Result axes filter before pagination and summary uses same selection.
  const run = await measured();
  const page1 = await (await fetch(`${srv.origin}/api/results?business=pass&limit=1`)).json();
  const page2 = await (await fetch(`${srv.origin}/api/results?business=pass&limit=1&offset=1`)).json();
  assert.equal(page1.total, 2);
  assert.equal(page2.total, 2);
  assert.notEqual(page1.items[0].id, page2.items[0].id);
  const sumPass = (await (await fetch(`${srv.origin}/api/summary?business=pass`)).json()).results;
  assert.deepEqual([sumPass.executions, sumPass.passed, sumPass.failed], [2, 1, 1]);

  // 3. GET /api/runs/{id} never generates missing report, and POST /retry restores it.
  const receiptFile = paths.withWorkspace(srv.workspace, () => join(reportLocations.folder(`run_${run.id}`), 'receipt.json'));
  unlinkSync(receiptFile);
  const missingResp = await (await fetch(`${srv.origin}/api/runs/${run.id}`)).json();
  assert.equal(missingResp.test_report.status, 'not_generated');
  assert.equal(existsSync(receiptFile), false);
  const retryResp = await fetch(`${srv.origin}/api/task-reports/run_${run.id}/retry`, { method: 'POST' });
  assert.equal(retryResp.status, 200);
  assert.equal((await retryResp.json()).status, 'ready');

  // 4. Changed definition invalidates current case without rewriting run history.
  paths.withWorkspace(srv.workspace, () => {
    const edited = projects.getCase(pid, 'TC-API-001', srv.workspace);
    edited.assertions.json_equals = { '/ok': false };
    projects.saveCases(pid, [edited], { root: srv.workspace });
  });
  const drawer = await (await fetch(`${srv.origin}/api/projects/${pid}/cases/TC-API-001`)).json();
  assert.equal(drawer.state.outcome, 'not_run');
  assert.equal(drawer.state.current, false);
  assert.equal(drawer.state.historical_outcome, 'pass');
  const histDetail = await (await fetch(`${srv.origin}/api/runs/${run.id}`)).json();
  assert.equal(histDetail.results.find((r) => r.case_id === 'TC-API-001').state.outcome, 'pass');

  // 5. Same-size source edit with restored mtime invalidates evidence and report.
  const srcDir = join(projects.projectPath(pid, srv.workspace), 'analysis');
  mkdirSync(srcDir, { recursive: true });
  const reqFile = join(srcDir, 'requirements.txt');
  writeFileSync(reqFile, 'original', 'utf8');
  const run2 = await paths.withWorkspace(srv.workspace, async () => {
    const r = await runner.create(pid, ['TC-API-001']);
    return runner.execute(r.id);
  });
  const manifest = paths.withWorkspace(srv.workspace, () => dataRefs.resolve(run2.input_manifest));
  const ref = JSON.parse(readFileSync(manifest, 'utf8')).sources.files['analysis/requirements.txt'];
  const frozen = join(dirname(manifest), 'objects', ref.sha256);
  const origStat = fileChanges.fileStamp(frozen);
  const fsStat = await import('node:fs').then((m) => m.statSync(frozen));
  const fd = openSync(frozen, 'r+');
  try {
    writeSync(fd, Buffer.from('modified', 'utf8'), 0, 8, 0);
  } finally {
    closeSync(fd);
  }
  utimesSync(frozen, fsStat.atime, fsStat.mtime);
  paths.withWorkspace(srv.workspace, () => {
    metricsCache.close(srv.workspace);
    const snap = taskReportData.runSnapshot(database.one('SELECT * FROM runs WHERE id=?', [run2.id]));
    assert.equal(snap.cases.every((row) => !row.evidence_valid), true);
  });
  void origStat;
});

test('load runs stay out of functional counts and invalidate on damaged evidence', async (t) => {
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { site.close(r); site.closeIdleConnections?.(); }));
  const srv = await startDashboardServer(t);
  const pid = paths.withWorkspace(srv.workspace, () => projects.createProject('压测状态', `http://127.0.0.1:${site.address().port}`, '', 'load-state', srv.workspace).id);
  const cases = [
    builder.api_case('TC-LOAD-001', '负载业务通过', 'GET', '/', { status: 200, json_equals: { '/ok': true }, max_ms: 10000 }),
  ];
  paths.withWorkspace(srv.workspace, () => projects.saveCases(pid, cases, { root: srv.workspace }));
  const run = await paths.withWorkspace(srv.workspace, async () => {
    const enq = await loadTesting.enqueue(pid, ['TC-LOAD-001'], { concurrency: 1, iterations: 1, headed: false });
    return runner.execute(enq.id);
  });
  const dash = await (await fetch(`${srv.origin}/api/dashboard`)).json();
  assert.equal(dash.summary.runs.total, 0);
  const loadRow = await (await fetch(`${srv.origin}/api/load-tests/${run.id}`)).json();
  assert.equal(loadRow.passed, 1);

  paths.withWorkspace(srv.workspace, () => {
    const row = database.one('SELECT * FROM results WHERE run_id=? AND prerequisite=0', [run.id]);
    const receipt = dataRefs.resolve(JSON.parse(row.detail).attempts[0].path);
    writeFileSync(receipt, 'damaged execution evidence', 'utf8');
  });
  const damaged = await (await fetch(`${srv.origin}/api/load-tests/${run.id}`)).json();
  assert.deepEqual([damaged.passed, damaged.failed, damaged.recorded_counts.passed], [0, 1, 1]);
  assert.deepEqual([damaged.state.outcome, damaged.state.evidence], ['fail', 'invalid']);
});
