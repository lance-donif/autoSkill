import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as dataPreferences from '../skills/autoskill/app/autoskill/data-preferences.mjs';
import * as dataStore from '../skills/autoskill/app/autoskill/data-store.mjs';
import * as dataTransfer from '../skills/autoskill/app/autoskill/data-transfer.mjs';
import * as deletion from '../skills/autoskill/app/autoskill/deletion.mjs';
import * as deliverables from '../skills/autoskill/app/autoskill/deliverables.mjs';
import * as failureArchive from '../skills/autoskill/app/autoskill/failure-archive.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as platformAccounts from '../skills/autoskill/app/autoskill/platform-accounts.mjs';
import * as projectMaterials from '../skills/autoskill/app/autoskill/project-materials.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as runtimeLog from '../skills/autoskill/app/autoskill/runtime-log.mjs';
import * as secrets from '../skills/autoskill/app/autoskill/secrets.mjs';
import * as share from '../skills/autoskill/app/autoskill/share.mjs';
import * as syncConflicts from '../skills/autoskill/app/autoskill/sync-conflicts.mjs';
import * as syncImport from '../skills/autoskill/app/autoskill/sync-import.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import { readZipEntries } from '../skills/autoskill/app/autoskill/zip.mjs';

function makeRoot(prefix = 'autoskill-sync-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(paths.localPath(root), { recursive: true });
  return root;
}

function makeUiCase(id, title, { internalId = null, actionValue = 'hello' } = {}) {
  const c = builder.ui_case(id, title, {
    start_url: 'https://example.com',
    actions: [{ action: 'fill', by: 'css', value: actionValue, locators: [{ by: 'css', value: '#q' }] }],
    assertions: [{ assertion: 'url_contains', expected: 'example.com' }],
  });
  c.requirement_ids = ['REQ-001'];
  if (internalId) c.extensions.internal_id = internalId;
  return c;
}

test('data-transfer and data-store initialize, snapshot SQLite via VACUUM INTO, export, and import cleanly', () => {
  const srcRoot = makeRoot('autoskill-src-');
  const outRoot = makeRoot('autoskill-out-');
  const dstRoot = mkdtempSync(join(tmpdir(), 'autoskill-dst-'));
  rmSync(dstRoot, { recursive: true, force: true });
  try {
    const initRes = dataStore.ensureInitialized(srcRoot);
    assert.equal(initRes.status, 'ready');
    assert.ok(initRes.data_id);

    projects.createProject('迁移验证项目', 'https://app.example.com', 'web', 'migrate-demo', srcRoot);
    const prefs = dataPreferences.update({ dashboard: { theme: 'dark', headed: true } }, srcRoot);
    assert.equal(prefs.dashboard.headed, true);
    assert.equal(dataPreferences.read(srcRoot).dashboard.theme, 'dark');

    const zipOut = join(outRoot, 'backup.zip');
    const exported = dataStore.exportData(zipOut, srcRoot);
    assert.equal(existsSync(exported.path || zipOut), true);

    const imported = dataStore.importData(zipOut, dstRoot);
    assert.ok(imported.data_id);
    const loadedProjects = projects.listProjects(dstRoot);
    assert.ok(loadedProjects.some((p) => p.id === 'migrate-demo'));
  } finally {
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(outRoot, { recursive: true, force: true });
    rmSync(dstRoot, { recursive: true, force: true });
  }
});

test('share packs full and sync archives without leaking passwords and imports cleanly', () => {
  const rootA = makeRoot('autoskill-share-a-');
  const rootB = makeRoot('autoskill-share-b-');
  try {
    projects.createProject('分享演示', 'https://share.example.com', 'web', 'share-demo', rootA);
    projects.setAuth('share-demo', { mode: 'account_password', password: 'MOCK_SYNC_PASS_001' }, rootA);
    const c1 = makeUiCase('TC-UI-001', '已通过用例', { internalId: 'uid-11111111111141118111111111111111' });
    const c2 = makeUiCase('TC-UI-002', '未通过用例', { internalId: 'uid-22222222222242228222222222222222' });
    projects.saveCases('share-demo', [c1, c2], {
      requirementRecords: [{ id: 'REQ-001', module: '首页', title: '需求一', source: 'prd.md' }],
      root: rootA,
    });

    // Record a Pass run result in SQLite for TC-UI-001 only.
    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id,project_id,engine,trigger,status,created_at) VALUES(?,?,?,?,?,?)',
      ).run('run-pass-1', 'share-demo', 'playwright', 'manual', 'Pass', '2026-01-01T00:00:00Z');
      conn.prepare(
        'INSERT INTO results(run_id,project_id,case_id,case_title,kind,engine,status,started_at,prerequisite,reason,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-pass-1', 'share-demo', 'TC-UI-001', '已通过用例', 'ui', 'playwright', 'Pass', '2026-01-01T00:00:00Z', 0, '', JSON.stringify({ business_status: 'Pass' }));
    }), { root: rootA });

    const fullZip = join(rootA, 'full-share.zip');
    const fullMeta = share.packFull(fullZip, ['share-demo'], { root: rootA });
    assert.equal(existsSync(fullMeta.path), true);
    const fullEntries = readZipEntries(fullZip);
    assert.equal(fullEntries.get('projects/share-demo/auth.json').toString('utf8').includes('MOCK_SYNC_PASS_001'), false);

    const syncZip = join(rootA, 'sync-share.zip');
    share.packSync(syncZip, ['share-demo'], { root: rootA });
    const syncCases = JSON.parse(readZipEntries(syncZip).get('projects/share-demo/cases.json').toString('utf8'));
    assert.deepEqual(syncCases.map((c) => c.id), ['TC-UI-001']);

    const importRes = share.importPack(fullZip, { root: rootB });
    assert.equal(importRes.imported.length, 1);
    assert.equal(projects.cases('share-demo', { root: rootB }).length, 2);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test('sync-conflicts detects, splits, exports both sides, and sync-import deduplicates by sha256', () => {
  const root = makeRoot('autoskill-conflict-');
  try {
    projects.createProject('冲突项目', 'https://conflict.example.com', 'web', 'conflict-demo', root);
    const internalId = 'uid-33333333333343338333333333333333';
    const localCase = makeUiCase('TC-UI-001', '本地版本', { internalId, actionValue: 'local-val' });
    projects.saveCases('conflict-demo', [localCase], {
      requirementRecords: [{ id: 'REQ-001', module: '首页', title: '需求一', source: 'prd.md' }],
      root,
    });

    const incomingCase = makeUiCase('TC-UI-099', '远端版本', { internalId, actionValue: 'remote-val' });
    const mergeOut = syncConflicts.mergeProjectSync(
      'conflict-demo',
      { config: {}, cases: [incomingCase] },
      { root, source: 'remote.zip' },
    );
    assert.ok(mergeOut.conflict_id);

    const bothZip = syncConflicts.exportBoth(mergeOut.conflict_id, join(root, 'both.zip'), { root });
    assert.equal(existsSync(bothZip.path), true);

    const resolved = syncConflicts.resolve(mergeOut.conflict_id, { cases: { 'TC-UI-001': 'split' } }, { root });
    assert.equal(resolved.status, 'resolved');
    assert.equal(projects.cases('conflict-demo', { root }).length, 2);

    // Build a sync pack and test sync-import scan + duplicate hash skip.
    const syncDir = join(root, 'dropzone');
    mkdirSync(syncDir, { recursive: true });
    const packPath = join(syncDir, 'incoming-sync.zip');
    share.packFull(packPath, ['conflict-demo'], { root });
    writeFileSync(join(syncDir, 'partial.zip.crdownload'), 'temp', 'utf8');

    const rootTarget = makeRoot('autoskill-sync-target-');
    try {
      const scan1 = syncImport.scan(syncDir, { stableSeconds: 0, root: rootTarget });
      assert.equal(scan1.imported.length, 1);
      const scan2 = syncImport.scan(syncDir, { stableSeconds: 0, root: rootTarget });
      assert.equal(scan2.skipped.length, 1);
      assert.equal(syncImport.status(rootTarget).processed_count, 1);
    } finally {
      rmSync(rootTarget, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failure-archive builds sanitized error pack ZIP and project-materials, deliverables, deletion work cleanly', async () => {
  const root = makeRoot('autoskill-archive-');
  try {
    projects.createProject('交付演示', 'https://deliver.example.com', 'web', 'deliver-demo', root);
    platformAccounts.upsertPlatform('plat-1', { name: '测试平台', login_url: 'https://deliver.example.com/login' }, root);
    platformAccounts.upsertAccount('acct-1', {
      platform_id: 'plat-1',
      username: 'mock_user',
      password: 'MOCK_SYNC_PASS_999',
    }, root);

    const c1 = makeUiCase('TC-UI-001', '测试用例一');
    const c2 = makeUiCase('TC-UI-002', '测试用例二');
    projects.saveCases('deliver-demo', [c1, c2], {
      requirementRecords: [{ id: 'REQ-001', module: '首页', title: '需求一', source: 'prd.md' }],
      root,
    });

    // Write knowledge material & inspect inventory/export.
    const written = projectMaterials.writeKnowledge('deliver-demo', 'knowledge/flows.md', '# 业务流\n\n- 登录 -> 下单\n', null, root);
    assert.equal(written.path, 'knowledge/flows.md');
    const inv = projectMaterials.inventory('deliver-demo', { category: 'knowledge', root });
    assert.ok(inv.items.some((i) => i.path === 'knowledge/flows.md'));

    // Create a failed run with evidence and verify password scrubbing in error pack ZIP.
    const evidenceDir = join(paths.localPath(root), 'runs', 'run-fail-1');
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, 'trace.json'), JSON.stringify({
      error: 'login failed with MOCK_SYNC_PASS_999',
      password: 'MOCK_SYNC_PASS_999',
    }), 'utf8');
    writeFileSync(join(evidenceDir, 'session.json'), '{"cookies":["secret"]}', 'utf8');
    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id,project_id,engine,trigger,status,created_at,account_id) VALUES(?,?,?,?,?,?,?)',
      ).run('run-fail-1', 'deliver-demo', 'playwright', 'manual', 'Fail', '2026-01-01T00:00:00Z', 'acct-1');
    }), { root });
    runtimeLog.error('runner', 'Failed using MOCK_SYNC_PASS_999', { run_id: 'run-fail-1', project_id: 'deliver-demo', root });

    assert.equal(failureArchive.hasErrorPack('run-fail-1', { root }), true);
    const pack = failureArchive.forRun('run-fail-1', { root });
    const packEntries = readZipEntries(pack.path);
    assert.equal(packEntries.has('evidence/session.json'), false);
    const traceText = packEntries.get('evidence/trace.json').toString('utf8');
    assert.equal(traceText.includes('MOCK_SYNC_PASS_999'), false);

    // Deliverables copy & planReceipt.
    const srcDoc = join(root, 'sample-cases.xlsx');
    writeFileSync(srcDoc, 'dummy-xlsx', 'utf8');
    const receipt = await deliverables.planReceipt('deliver-demo', {
      sourcePath: srcDoc,
      requirement: '需求A',
      root,
    });
    assert.equal(receipt.status, 'delivered');
    assert.equal(existsSync(receipt.destination), true);

    // Deletion: delete one case and one run.
    const delCaseRes = deletion.deleteCases('deliver-demo', ['TC-UI-002'], { root });
    assert.deepEqual(delCaseRes.deleted, ['TC-UI-002']);
    assert.equal(projects.cases('deliver-demo', { root }).length, 1);

    const delRunRes = deletion.deleteRuns('deliver-demo', ['run-fail-1'], { root });
    assert.deepEqual(delRunRes.deleted, ['run-fail-1']);
    assert.equal(existsSync(evidenceDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('share.importPack overwrite cleans deleted_cases cleanly and failure-archive scrubs env/manifest secrets', () => {
  const rootA = makeRoot('autoskill-ovr-a-');
  const rootB = makeRoot('autoskill-ovr-b-');
  try {
    projects.createProject('覆盖项目', 'https://ovr.example.com', 'web', 'ovr-demo', rootA);
    projects.setConfig('ovr-demo', {
      base_url: 'https://ovr.example.com',
      environments: [{ id: 'staging', name: '预发', variables: { API_TOKEN: 'MOCK_ENV_TOKEN_001' } }],
    }, rootA);
    secrets.setSecret('CASE_SECRET_KEY', 'MOCK_CASE_SECRET_456', rootA);
    const c1 = makeUiCase('TC-UI-001', '用例一');
    c1.extensions.automation.actions[0].value = '${ENV:CASE_SECRET_KEY}';
    const c2 = makeUiCase('TC-UI-002', '用例二');
    projects.saveCases('ovr-demo', [c1, c2], {
      requirementRecords: [{ id: 'REQ-001', module: '首页', title: '需求一', source: 'prd.md' }],
      root: rootA,
    });
    projects.deleteCase('ovr-demo', 'TC-UI-002', rootA);

    const packZip = join(rootA, 'ovr.zip');
    share.packFull(packZip, ['ovr-demo'], { root: rootA });
    const firstImport = share.importPack(packZip, { root: rootB });
    assert.equal(firstImport.imported.length, 1);
    const secondImport = share.importPack(packZip, { overwrite: true, root: rootB });
    assert.equal(secondImport.imported.length, 1);

    const manifestFile = join(paths.localPath(rootA), 'execution-inputs', 'm1.json');
    mkdirSync(join(paths.localPath(rootA), 'execution-inputs'), { recursive: true });
    writeFileSync(manifestFile, JSON.stringify({
      credentials: { CUSTOM: 'MANIFEST_CRED_789' },
      _account_credentials: {
        acctA: {
          username: 'mock_nested',
          password: 'MOCK_ACCOUNT_PASS_321',
          variables: { TOKEN_VAR: 'NESTED_VAR_SECRET_555' },
        },
      },
    }), 'utf8');
    const evDir = join(paths.localPath(rootA), 'runs', 'run-sec-1');
    mkdirSync(evDir, { recursive: true });
    writeFileSync(
      join(evDir, 'debug.log'),
      'arr=MOCK_ENV_TOKEN_001 ref=MOCK_CASE_SECRET_456 man=MANIFEST_CRED_789 acct=MOCK_ACCOUNT_PASS_321 nested=NESTED_VAR_SECRET_555',
      'utf8',
    );
    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id,project_id,engine,trigger,status,created_at,input_manifest) VALUES(?,?,?,?,?,?,?)',
      ).run('run-sec-1', 'ovr-demo', 'playwright', 'manual', 'Fail', '2026-01-01T00:00:00Z', manifestFile);
    }), { root: rootA });

    const errPack = failureArchive.forRun('run-sec-1', { root: rootA });
    const text = readZipEntries(errPack.path).get('evidence/debug.log').toString('utf8');
    assert.equal(text.includes('MOCK_ENV_TOKEN_001'), false);
    assert.equal(text.includes('MOCK_CASE_SECRET_456'), false);
    assert.equal(text.includes('MANIFEST_CRED_789'), false);
    assert.equal(text.includes('MOCK_ACCOUNT_PASS_321'), false);
    assert.equal(text.includes('NESTED_VAR_SECRET_555'), false);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test('share.packSync includes passing API cases with real assertions and defaults null outputPath cleanly', () => {
  const root = makeRoot('autoskill-apisync-');
  try {
    projects.createProject('接口同步', 'https://apisync.example.com', 'api', 'apisync-demo', root);
    const apiPass = builder.api_case('TC-API-001', '查询用户', 'GET', '/users', {
      status: 200,
      json_equals: { '/ok': true },
    });
    apiPass.requirement_ids = ['REQ-001'];
    const apiWeak = builder.api_case('TC-API-002', '弱断言接口', 'GET', '/weak', { status: 200 });
    apiWeak.requirement_ids = ['REQ-001'];
    projects.saveCases('apisync-demo', [apiPass, apiWeak], {
      requirementRecords: [{ id: 'REQ-001', module: '用户', title: '用户查询', source: 'api.yaml' }],
      root,
    });
    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id,project_id,engine,trigger,status,created_at) VALUES(?,?,?,?,?,?)',
      ).run('run-api-1', 'apisync-demo', 'http', 'manual', 'Pass', '2026-01-01T00:00:00Z');
      conn.prepare(
        'INSERT INTO results(run_id,project_id,case_id,case_title,kind,engine,status,started_at,prerequisite,reason,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-api-1', 'apisync-demo', 'TC-API-001', '查询用户', 'api', 'http', 'Pass', '2026-01-01T00:00:00Z', 0, '', JSON.stringify({ business_status: 'Pass' }));
      conn.prepare(
        'INSERT INTO results(run_id,project_id,case_id,case_title,kind,engine,status,started_at,prerequisite,reason,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      ).run('run-api-1', 'apisync-demo', 'TC-API-002', '弱断言接口', 'api', 'http', 'Pass', '2026-01-01T00:00:00Z', 0, '', JSON.stringify({ business_status: 'Pass' }));
    }), { root });

    const syncRes = share.packSync(null, ['apisync-demo'], { root });
    assert.equal(existsSync(syncRes.path), true);
    assert.equal(syncRes.mode, 'sync');
    const packedCases = JSON.parse(readZipEntries(syncRes.path).get('projects/apisync-demo/cases.json').toString('utf8'));
    assert.deepEqual(packedCases.map((c) => c.id), ['TC-API-001']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deliverables.planReceipt with explicit root locks under explicit root, not ambient AUTOSKILL_WORKSPACE', async () => {
  const ambientRoot = makeRoot('autoskill-ambient-');
  const explicitRoot = makeRoot('autoskill-explicit-');
  const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = ambientRoot;
  try {
    projects.createProject('交付锁隔离', 'https://lock.example.com', 'web', 'lock-demo', explicitRoot);
    const sourcePath = join(explicitRoot, 'source.xlsx');
    writeFileSync(sourcePath, 'dummy-xlsx', 'utf8');
    const res = await deliverables.planReceipt('lock-demo', {
      sourcePath,
      requirement: 'REQ-LOCK',
      root: explicitRoot,
      deliveryDir: join(explicitRoot, 'out'),
    });
    assert.equal(res.written, true);
    assert.equal(existsSync(join(paths.localPath(ambientRoot), 'locks')), false);
  } finally {
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    rmSync(ambientRoot, { recursive: true, force: true });
    rmSync(explicitRoot, { recursive: true, force: true });
  }
});

test('dataTransfer.inventory walks deeply nested directories cleanly with bigint ino tracking', () => {
  const root = makeRoot('autoskill-inv-');
  const snapDir = mkdtempSync(join(tmpdir(), 'autoskill-snap-'));
  const exportDir = mkdtempSync(join(tmpdir(), 'autoskill-exp-'));
  const exportZip = join(exportDir, 'export.zip');
  try {
    dataStore.ensureInitialized(root);
    let cur = root;
    for (let i = 0; i < 8; i += 1) {
      cur = join(cur, `nested-${i}`);
      mkdirSync(cur, { recursive: true });
      writeFileSync(join(cur, `file-${i}.txt`), `payload-${i}`, 'utf8');
    }
    const dirs = [];
    const [records] = dataTransfer.inventory(root, { directories: dirs });
    assert.equal(dirs.length >= 8, true);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(Object.keys(records).some((k) => k.endsWith(`nested-${i}/file-${i}.txt`)), true);
    }
    const snap = dataTransfer.snapshot(root, snapDir);
    assert.equal(Object.keys(snap.files).some((k) => k.endsWith('nested-7/file-7.txt')), true);
    const exported = dataStore.exportData(exportZip, root);
    assert.equal(existsSync(exported.path || exportZip), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(snapDir, { recursive: true, force: true });
    rmSync(exportDir, { recursive: true, force: true });
  }
});

test('dataStore.clearData clears cases, runs, caches and deliveries while preserving settings, credentials and optional projects', () => {
  const root = makeRoot('autoskill-clear-');
  try {
    dataStore.ensureInitialized(root);
    dataPreferences.update({ browser: 'system' }, root);
    secrets.setSecret('MOCK_API_TOKEN', 'mock-token-001', root);
    projects.createProject('清空验证项目', 'https://clear.example.test', 'web', 'clear-proj', root);
    const sampleCase = makeUiCase('TC-UI-001', '待清空用例');
    sampleCase.requirement_ids = [];
    projects.saveCases('clear-proj', [sampleCase], { root });

    // Seed caches, candidate cases, browser drafts, evidence sqlite, and delivery artifacts.
    const local = paths.localPath(root);
    for (const sub of ['case-candidates/cand-1', 'browser-drafts', 'browser-control', 'runs/run-1', 'error-packs', 'logs']) {
      mkdirSync(join(local, sub), { recursive: true });
    }
    writeFileSync(join(local, 'case-candidates/cand-1/candidate.json'), '{"id":"cand-1"}', 'utf8');
    writeFileSync(join(local, 'browser-drafts/dsh-1.json'), '{"steps":[]}', 'utf8');
    writeFileSync(join(local, 'browser-control/dsh-1.target'), 'http://127.0.0.1:8793', 'utf8');
    writeFileSync(join(local, 'runs/run-1/log.txt'), 'run log', 'utf8');
    writeFileSync(join(local, 'error-packs/run-1.zip'), 'zip', 'utf8');
    writeFileSync(join(local, 'evidence-checks.sqlite'), 'sqlite-cache', 'utf8');
    mkdirSync(join(root, 'autoSkill交付'), { recursive: true });
    writeFileSync(join(root, 'autoSkill交付/功能测试用例.xlsx'), 'xlsx', 'utf8');
    mkdirSync(join(root, 'projects/clear-proj/reports/r1'), { recursive: true });
    writeFileSync(join(root, 'projects/clear-proj/reports/r1/report.md'), '# report', 'utf8');

    // Mismatched expectedDataId must reject without modifying data.
    assert.throws(
      () => dataStore.clearData({ includeProjects: false, expectedDataId: 'wrong-id' }, root),
      (err) => err?.code === 'data_changed',
    );
    assert.equal(projects.cases('clear-proj', { root }).length, 1);

    // Clear cases and caches while preserving projects, settings, and credentials.
    const res1 = dataStore.clearData({ includeProjects: false }, root);
    assert.equal(res1.status, 'cleared');
    assert.equal(res1.cleared.cases, 1);
    assert.equal(projects.cases('clear-proj', { root }).length, 0);
    assert.equal(projects.listProjects(root).length, 1);
    assert.equal(existsSync(join(local, 'case-candidates/cand-1')), false);
    assert.equal(existsSync(join(local, 'browser-drafts/dsh-1.json')), false);
    assert.equal(existsSync(join(local, 'browser-control/dsh-1.target')), false);
    assert.equal(existsSync(join(local, 'runs/run-1')), false);
    assert.equal(existsSync(join(local, 'error-packs/run-1.zip')), false);
    assert.equal(existsSync(join(local, 'evidence-checks.sqlite')), false);
    assert.equal(existsSync(join(root, 'autoSkill交付/功能测试用例.xlsx')), false);
    assert.equal(existsSync(join(root, 'projects/clear-proj/reports')), false);
    assert.equal(dataPreferences.read(root).browser.mode, 'system');
    assert.equal(secrets.getSecret('MOCK_API_TOKEN', root), 'mock-token-001');

    // Clear again with includeProjects + includeCredentials + includeMaintenanceLocks deletes them while keeping settings.json.
    const fakeMaintDir = mkdtempSync(join(tmpdir(), 'autoskill-maint-'));
    try {
      writeFileSync(join(fakeMaintDir, 'stale-1.lock'), '', 'utf8');
      writeFileSync(join(fakeMaintDir, 'stale-2.lock'), '', 'utf8');
      const res2 = dataStore.clearData({
        includeProjects: true,
        includeCredentials: true,
        includeMaintenanceLocks: true,
        maintenanceDir: fakeMaintDir,
      }, root);
      assert.equal(res2.status, 'cleared');
      assert.equal(res2.cleared.projects, 1);
      assert.equal(res2.cleared.credentials_deleted, true);
      assert.equal(res2.cleared.maintenance_locks, 2);
      assert.equal(projects.listProjects(root).length, 0);
      assert.equal(existsSync(join(local, 'credentials.json')), false);
      assert.equal(existsSync(join(fakeMaintDir, 'stale-1.lock')), false);
      assert.equal(existsSync(join(fakeMaintDir, 'stale-2.lock')), false);
      assert.equal(dataPreferences.read(root).browser.mode, 'system');
      assert.deepEqual(secrets.names(root), []);
    } finally {
      rmSync(fakeMaintDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
