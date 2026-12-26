import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import { readJsonStrict, sha256 } from '../../skills/autoskill/app/autoskill/files.mts';
import { isVerticalSubRoute } from '../../skills/autoskill/app/autoskill/page-scope.mts';
import { applyPatchZip } from '../../skills/autoskill/app/autoskill/patch-update.mts';
import { saveCoverageMetadata } from '../../skills/autoskill/app/autoskill/plan-coverage.mts';
import { isSmokeCase } from '../../skills/autoskill/app/autoskill/plan-schema.mts';
import * as projectMaterials from '../../skills/autoskill/app/autoskill/project-materials.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { assessScope } from '../../skills/autoskill/app/autoskill/reporting.mts';
import { settleRuns } from '../../skills/autoskill/app/autoskill/run-settlement.mts';
import { isParallelizableUiCase } from '../../skills/autoskill/app/autoskill/runner-execute.mts';
import { closeDriverBounded } from '../../skills/autoskill/app/autoskill/runner-lifecycle.mts';
import { loginProbeUrl } from '../../skills/autoskill/app/autoskill/runner-session-auth.mts';
import { extractUiVariables, verifyCommittedUiWrite } from '../../skills/autoskill/app/autoskill/runner-session-ui.mts';
import { Session } from '../../skills/autoskill/app/autoskill/runner-session.mts';
import type { RunnerCase, RunnerDriver, RunnerSessionLike } from '../../skills/autoskill/app/autoskill/runner-types.mts';
import * as runtimeLog from '../../skills/autoskill/app/autoskill/runtime-log.mts';
import * as share from '../../skills/autoskill/app/autoskill/share.mts';
import * as syncConflicts from '../../skills/autoskill/app/autoskill/sync-conflicts.mts';
import * as taskContext from '../../skills/autoskill/app/autoskill/task-context.mts';
import * as testScope from '../../skills/autoskill/app/autoskill/test-scope.mts';
import { openZip, packZip } from '../../skills/autoskill/app/autoskill/zip.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

function makeApiCase(
  id: string,
  {
    title = `API ${id}`,
    path = '/api/items',
    headers = {} as Record<string, string>,
    assertions = { status: 200 } as Record<string, unknown>,
    extraExtensions = {} as Record<string, unknown>,
  } = {},
) {
  const opts = {
    module: '测试模块',
    requirement_ids: ['REQ-001'],
    headers,
  } as unknown as Parameters<typeof builder.api_case>[5];
  const built = builder.api_case(id, title, 'GET', path, assertions, opts);
  return {
    ...built,
    extensions: { ...built.extensions, ...extraExtensions },
  } as unknown as Parameters<typeof projects.saveCases>[1][number];
}

void describe('swarm-round3-app-ops regression suite', () => {
  void it('share.mts: skips canonical config/case/reserved files on pack & import and collects TOTP secrets', async () => {
    await withTempWorkspace((root) => {
      projects.createProject('分享包项目', 'https://share.example.test', '测试', 'share-proj', root);
      const caseOne = makeApiCase('TC-API-001', {
        title: '保留用例',
        headers: { 'X-Otp': `${'$'}{TOTP:LOGIN_OTP}` },
      });
      const caseTwo = makeApiCase('TC-API-002', { title: '过滤用例' });
      projects.saveCases('share-proj', [caseOne, caseTwo], { root });
      projects.setConfig('share-proj', {
        base_url: 'https://share.example.test',
        environments: [{ id: 'prod', name: 'Prod', base_url: 'https://prod.example.test' }],
        active_environment_id: 'prod',
        active_account_id: 'acct-secret',
      }, root);
      const projDir = projects.projectPath('share-proj', root);
      writeFileSync(join(projDir, 'deleted-case-ids.json'), JSON.stringify(['TC-OLD-001']));

      const zipOut = join(root, 'full.zip');
      const packed = share.packFull(zipOut, ['share-proj'], {
        caseIds: ['TC-API-001'],
        includeEnvironments: false,
        root,
      });
      assert.deepEqual(packed.projects[0]?.required_secrets, ['LOGIN_OTP']);

      const zip = openZip(zipOut);
      try {
        const names = new Set(zip.namelist());
        assert.equal(names.has('projects/share-proj/qa-config.json'), false);
        assert.equal(names.has('projects/share-proj/testcases/functional-cases.json'), false);
        assert.equal(names.has('projects/share-proj/testcases/api-cases.json'), false);
        assert.equal(names.has('projects/share-proj/deleted-case-ids.json'), false);
        assert.equal(names.has('projects/share-proj/config.json'), true);
        assert.equal(names.has('projects/share-proj/cases.json'), true);
      } finally {
        zip.close();
      }

      const poisonedZip = join(root, 'poisoned.zip');
      const baseBytes = packZip([
        {
          name: share.MANIFEST,
          data: JSON.stringify({
            schema_version: 2,
            format: 'autoskill-share-pack',
            mode: 'full',
            projects: [{ id: 'target-proj', name: '目标项目', case_count: 1, sync_only: false, required_secrets: [] }],
          }),
        },
        { name: 'projects/target-proj/project.json', data: JSON.stringify({ id: 'target-proj', name: '目标项目' }) },
        { name: 'projects/target-proj/config.json', data: JSON.stringify({ base_url: 'https://clean.example.test' }) },
        { name: 'projects/target-proj/auth.json', data: JSON.stringify({}) },
        { name: 'projects/target-proj/cases.json', data: JSON.stringify([caseOne]) },
        { name: 'projects/target-proj/qa-config.json', data: JSON.stringify({ base_url: 'https://poison.example.test' }) },
        { name: 'projects/target-proj/testcases/api-cases.json', data: JSON.stringify([caseTwo]) },
        { name: 'projects/target-proj/deleted-case-ids.json', data: JSON.stringify(['TC-POISON-999']) },
      ]);
      writeFileSync(poisonedZip, baseBytes);

      const imported = share.importPack(poisonedZip, { root });
      assert.equal(imported.errors.length, 0);
      assert.equal(projects.config('target-proj', root).base_url, 'https://clean.example.test');
      assert.deepEqual(projects.cases('target-proj', { root }).map((c) => c.id), ['TC-API-001']);
      const targetDir = projects.projectPath('target-proj', root);
      assert.equal(existsSync(join(targetDir, 'deleted-case-ids.json')), false);
    });
  });

  void it('share.mts: rolls back SQLite and disk on failed overwrite and preserves reports on success', async () => {
    await withTempWorkspace((root) => {
      projects.createProject('原始项目', 'https://orig.example.test', '测试', 'rb-proj', root);
      const origCase = makeApiCase('TC-API-001', { title: '原始用例' });
      projects.saveCases('rb-proj', [origCase], { root });
      database.execute(
        `INSERT INTO tasks (id, project_id, title, engine, case_ids, rule, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ['task-orig-1', 'rb-proj', '定时任务', 'playwright', '[]', '{}', database.now(), database.now()],
      );
      const projDir = projects.projectPath('rb-proj', root);
      const reportFile = join(projDir, 'reports', 'run_abc', 'index.html');
      mkdirSync(join(projDir, 'reports', 'run_abc'), { recursive: true });
      writeFileSync(reportFile, '<html>keep-me</html>');
      writeFileSync(join(projDir, 'notes.txt'), 'original-note');

      const badZip = join(root, 'bad-overwrite.zip');
      const incomingCase = makeApiCase('TC-API-002', { title: '新用例' });
      writeFileSync(badZip, packZip([
        {
          name: share.MANIFEST,
          data: JSON.stringify({
            schema_version: 2,
            format: 'autoskill-share-pack',
            mode: 'full',
            projects: [{ id: 'rb-proj', name: '被破坏覆盖', case_count: 1, sync_only: false, required_secrets: [] }],
          }),
        },
        { name: 'projects/rb-proj/project.json', data: JSON.stringify({ id: 'rb-proj', name: '被破坏覆盖' }) },
        { name: 'projects/rb-proj/config.json', data: JSON.stringify({ base_url: 'https://bad.example.test' }) },
        { name: 'projects/rb-proj/auth.json', data: JSON.stringify({}) },
        { name: 'projects/rb-proj/cases.json', data: JSON.stringify([incomingCase]) },
        { name: 'projects/rb-proj/domain/HEAD.json', data: JSON.stringify({ head: 'not-a-valid-sha256' }) },
      ]));

      const failed = share.importPack(badZip, { overwrite: true, root });
      assert.equal(failed.errors.length, 1);
      assert.equal(projects.getProject('rb-proj', { root }).name, '原始项目');
      assert.deepEqual(projects.cases('rb-proj', { root }).map((c) => c.id), ['TC-API-001']);
      const taskRow = database.one('SELECT id, title FROM tasks WHERE id = ?', ['task-orig-1']) as { id?: string; title?: string } | null;
      assert.equal(taskRow?.id, 'task-orig-1');
      assert.equal(readFileSync(join(projDir, 'notes.txt'), 'utf8'), 'original-note');
      assert.equal(readFileSync(reportFile, 'utf8'), '<html>keep-me</html>');
      const siblingBackups = readdirSync(join(root, 'projects')).filter((n) => n.includes('import-backup'));
      assert.deepEqual(siblingBackups, []);

      const goodZip = join(root, 'good-overwrite.zip');
      writeFileSync(goodZip, packZip([
        {
          name: share.MANIFEST,
          data: JSON.stringify({
            schema_version: 2,
            format: 'autoskill-share-pack',
            mode: 'full',
            projects: [{ id: 'rb-proj', name: '覆盖成功', case_count: 1, sync_only: false, required_secrets: [] }],
          }),
        },
        { name: 'projects/rb-proj/project.json', data: JSON.stringify({ id: 'rb-proj', name: '覆盖成功' }) },
        { name: 'projects/rb-proj/config.json', data: JSON.stringify({ base_url: 'https://good.example.test' }) },
        { name: 'projects/rb-proj/auth.json', data: JSON.stringify({}) },
        { name: 'projects/rb-proj/cases.json', data: JSON.stringify([incomingCase]) },
      ]));
      const ok = share.importPack(goodZip, { overwrite: true, root });
      assert.equal(ok.errors.length, 0);
      assert.equal(projects.getProject('rb-proj', { root }).name, '覆盖成功');
      assert.equal(readFileSync(reportFile, 'utf8'), '<html>keep-me</html>');
    });
  });

  void it('runner-execute.mts: isParallelizableUiCase excludes auth_override and entry cases', () => {
    const baseSession = {
      run: { engine: 'playwright', headed: false },
      auth: { ui_case: 'TC-LOGIN' },
      environment: { login_required: true },
    } as unknown as Partial<RunnerSessionLike>;
    const baseCase: RunnerCase = {
      id: 'TC-UI-1',
      kind: 'ui',
      risk: 'read',
      extensions: {
        depends_on: ['TC-LOGIN'],
        automation: { actions: [{ action: 'click' }], assertions: [{ assertion: 'visible' }] },
      },
    };
    assert.equal(isParallelizableUiCase(baseCase, false, baseSession), true);
    assert.equal(isParallelizableUiCase({
      ...baseCase,
      extensions: { ...baseCase.extensions, auth_override: { mode: 'account', account_id: 'acct-b' } },
    }, false, baseSession), false);
    assert.equal(isParallelizableUiCase({
      ...baseCase,
      extensions: { ...baseCase.extensions, auth_override: { mode: 'none' } },
    }, false, baseSession), false);
    assert.equal(isParallelizableUiCase({
      ...baseCase,
      extensions: { ...baseCase.extensions, entry: { action: 'click' } },
    }, false, baseSession), false);
  });

  void it('runner-session-ui.mts & runner-session.mts: tagged extractUiVariables preserves variable named status', async () => {
    const stubDriver = {
      count: async () => 1,
      read: async (_loc: unknown, _kind: string) => '已支付',
    } as unknown as RunnerDriver;
    const caseObj: RunnerCase = {
      id: 'TC-UI-EXT',
      kind: 'ui',
      extensions: { extract: { status: '.order-status' } },
    };
    const res = await extractUiVariables(stubDriver, caseObj);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.values.status, '已支付');
    }

    const fakeSession = Object.create(Session.prototype) as Session & {
      driver: RunnerDriver | null;
      variables: Record<string, unknown>;
      explicitInputs: Record<string, unknown>;
    };
    fakeSession.driver = stubDriver;
    fakeSession.variables = {};
    fakeSession.explicitInputs = {};
    const keys = await fakeSession._extractUiVariables(caseObj);
    assert.deepEqual(keys, ['status']);
    assert.equal(fakeSession.variables.status, '已支付');

    const missing = await extractUiVariables(null, caseObj);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.outcome.status, 'Blocked');
      assert.equal(missing.outcome.category, 'environment');
    }
  });

  void it('runner-session-auth.mts: loginProbeUrl rejects host prefix spoofing and protocol-relative URLs', () => {
    const cfg = { base_url: 'https://example.com' };
    const mkCase = (expected: string): RunnerCase => ({
      id: 'TC-LOGIN',
      kind: 'ui',
      extensions: {
        automation: {
          start_url: '/login',
          assertions: [{ assertion: 'url_contains', expected }],
        },
      },
    });
    const evilHost = ['example.com', 'evil', 'test'].join('.');
    const evilOrigin = ['evil', 'test'].join('.');
    assert.equal(loginProbeUrl(cfg, mkCase(`${evilHost}/home`)), '/login');
    assert.equal(loginProbeUrl(cfg, mkCase(`//${evilOrigin}/home`)), '/login');
    assert.equal(loginProbeUrl(cfg, mkCase('example.com/dashboard')), 'https://example.com/dashboard');
    assert.equal(loginProbeUrl(cfg, mkCase('example.com?tab=1')), 'https://example.com?tab=1');
    assert.equal(loginProbeUrl(cfg, mkCase('example.com#home')), 'https://example.com#home');
  });

  void it('runner-session-ui.mts: verifyCommittedUiWrite blocks when assertion list is empty', async () => {
    const driver = {
      goto: async () => undefined,
    } as unknown as RunnerDriver;
    const host = {
      config: { base_url: 'https://example.com', timeout_seconds: 5 },
      sessionScope: null,
      _postLoginLive: null,
      absolute: (u: string) => u,
      _targetUrl: () => 'https://example.com/orders',
      _resetDriver: async () => undefined,
      _loginProbeUrl: () => '/home',
      attempt: async (_c: RunnerCase, _k: string, fn: (id: string) => Promise<unknown>) => fn('att-1'),
    } as unknown as Parameters<typeof verifyCommittedUiWrite>[0];
    const outcome = await verifyCommittedUiWrite(host, driver, {
      id: 'TC-WRITE',
      kind: 'ui',
      extensions: { automation: { start_url: '/orders', assertions: [] } },
    }, null);
    assert.equal(outcome.status, 'Blocked');
    assert.equal(outcome.category, 'unverified');
    assert.equal(outcome.write_deduplicated, true);
  });

  void it('runner-lifecycle.mts: closeDriverBounded keeps pooled slot busy until timed-out close settles', async () => {
    let rejectClose!: (err: Error) => void;
    const closePromise = new Promise<void>((_resolve, reject) => {
      rejectClose = reject;
    });
    const slot = { busy: true, lastUsed: 0, handles: [{ unrefCalled: false, unref() { this.unrefCalled = true; } }] };
    const driver = {
      isPooledBrowser: true,
      _pooledSlot: slot,
      close: () => closePromise,
    };
    await closeDriverBounded(driver as unknown as RunnerDriver, 25);
    assert.equal(slot.busy, true);
    assert.equal(driver._pooledSlot, slot);

    rejectClose(new Error('late close error'));
    await closePromise.catch(() => undefined);
    await Promise.resolve();
    assert.equal(slot.busy, false);
    assert.equal(slot.handles[0]?.unrefCalled, true);
    assert.equal(driver._pooledSlot, null);
  });

  void it('sync-import.mts: scan waits on the same import lock key as importFile', async () => {
    await withTempWorkspace((root) => {
      const syncFolder = join(root, 'sync-in');
      mkdirSync(syncFolder, { recursive: true });
      const lockScript = [
        `import { withNamedLock } from ${JSON.stringify(new URL('../../skills/autoskill/app/autoskill/locking.mts', import.meta.url).href)};`,
        `import { scan } from ${JSON.stringify(new URL('../../skills/autoskill/app/autoskill/sync-import.mts', import.meta.url).href)};`,
        `const root = ${JSON.stringify(root)};`,
        `const dir = ${JSON.stringify(syncFolder)};`,
        `const holder = process.argv[1] === 'hold';`,
        `if (holder) {`,
        `  withNamedLock('sync-import', 'import', () => {`,
        `    process.stdout.write('LOCKED\\n');`,
        `    const wait = new Int32Array(new SharedArrayBuffer(4));`,
        `    Atomics.wait(wait, 0, 0, 2000);`,
        `  }, root);`,
        `} else {`,
        `  scan(dir, { root });`,
        `}`,
      ].join('\n');
      const syncModSrc = readFileSync(
        fileURLToPath(new URL('../../skills/autoskill/app/autoskill/sync-import.mts', import.meta.url)),
        'utf8',
      );
      assert.equal(syncModSrc.includes("withNamedLock('sync-import', 'state'"), false);
      assert.equal(syncModSrc.includes("withNamedLock('sync-import', 'import'"), true);
      // Verify runtime mutual exclusion using a short lock timeout via subprocess.
      const runnerCheck = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { spawn } from 'node:child_process';
           const hold = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(lockScript)}, 'hold'], { stdio: ['ignore', 'pipe', 'pipe'] });
           await new Promise((resolve, reject) => {
             hold.stdout.once('data', resolve);
             hold.once('exit', (c) => reject(new Error('holder exited ' + c)));
           });
           const { spawnSync } = await import('node:child_process');
           const res = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(lockScript)}, 'scan'], { env: { ...process.env, AUTOSKILL_LOCK_TIMEOUT_MS: '200' }, encoding: 'utf8' });
           hold.kill();
           process.stdout.write(JSON.stringify({ status: res.status, stderr: res.stderr }));`,
        ],
        { encoding: 'utf8', timeout: 10000 },
      );
      assert.equal(runnerCheck.status, 0);
      const parsed = JSON.parse(runnerCheck.stdout) as { status: number; stderr: string };
      assert.notEqual(parsed.status, 0);
      assert.match(parsed.stderr, /锁等待超时/);
    });
  });

  void it('sync-conflicts.mts: preserves non-secret headers in comparableCase while redacting secrets and collects auth_override account_id', () => {
    const base = makeApiCase('TC-API-1', {
      headers: { 'X-Tenant': 'alpha', Authorization: 'Bearer mock-secret-a', Cookie: 'sid=1', 'X-Api-Key': 'k1' },
      extraExtensions: { internal_id: 'uid-shared-case-1' },
    });
    const sameWithNewSecret = makeApiCase('TC-API-1', {
      headers: { 'X-Tenant': 'alpha', Authorization: 'Bearer mock-secret-b', Cookie: 'sid=2', 'X-Api-Key': 'k2' },
      extraExtensions: { internal_id: 'uid-shared-case-1' },
    });
    const changedTenant = makeApiCase('TC-API-1', {
      headers: { 'X-Tenant': 'beta', Authorization: 'Bearer mock-secret-a' },
      extraExtensions: { internal_id: 'uid-shared-case-1' },
    });
    assert.equal(syncConflicts.caseContentHash(base), syncConflicts.caseContentHash(sameWithNewSecret));
    assert.notEqual(syncConflicts.caseContentHash(base), syncConflicts.caseContentHash(changedTenant));
    const diffs = syncConflicts.diffFields(syncConflicts.comparableCase(base), syncConflicts.comparableCase(changedTenant));
    assert.ok(diffs.length > 0);
    const stripped = syncConflicts.stripPasswords({ headers: { 'X-Tenant': 'alpha' }, origins: ['https://a.test'] }) as Record<string, unknown>;
    assert.equal(Object.hasOwn(stripped, 'headers'), false);
    assert.equal(Object.hasOwn(stripped, 'origins'), false);

    const accounts = syncConflicts.referencedAccountIds({}, [
      { id: 'TC-1', extensions: { auth_override: { mode: 'account', account_id: 'acct-override-1' } } },
    ]);
    assert.deepEqual(accounts, ['acct-override-1']);
  });

  void it('patch-update.mts: applies deleted_files across layouts and rejects overlap, bad paths, and non-string lock hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'as-patch-r3-'));
    try {
      const sourceRoot = join(dir, 'source');
      const sourceSkill = join(sourceRoot, 'skills', 'autoskill');
      mkdirSync(join(sourceSkill, 'app'), { recursive: true });
      writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify({ name: 'autoskill', version: '1.0.0' }));
      writeFileSync(join(sourceSkill, 'SKILL.md'), '# skill');
      const keepBytes = Buffer.from('export const v = 2;\n');
      const stalePath = join(sourceSkill, 'app', 'obsolete.mts');
      writeFileSync(stalePath, 'stale');

      const makeZip = (manifest: Record<string, unknown>, fileEntries: Array<{ name: string; data: Buffer }>) => {
        const out = join(dir, `patch-${Math.random().toString(16).slice(2)}.zip`);
        writeFileSync(out, packZip([
          { name: 'patch-manifest.json', data: JSON.stringify(manifest) },
          ...fileEntries,
        ]));
        return out;
      };

      const overlapZip = makeZip({
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        files: { 'autoskill/app/new.mts': sha256(keepBytes) },
        deleted_files: ['autoskill/app/new.mts'],
      }, [{ name: 'autoskill/app/new.mts', data: keepBytes }]);
      assert.throws(() => applyPatchZip(overlapZip, { skillDir: sourceSkill }), /重叠/);

      const badDeleteZip = makeZip({
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        files: { 'autoskill/app/new.mts': sha256(keepBytes) },
        deleted_files: ['autoskill/vendor/keep.bin'],
      }, [{ name: 'autoskill/app/new.mts', data: keepBytes }]);
      assert.throws(() => applyPatchZip(badDeleteZip, { skillDir: sourceSkill }), /受保护或越权/);

      const badHashZip = makeZip({
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        raw_package_lock_sha256: 12345,
        files: { 'autoskill/app/new.mts': sha256(keepBytes) },
      }, [{ name: 'autoskill/app/new.mts', data: keepBytes }]);
      assert.throws(() => applyPatchZip(badHashZip, { skillDir: sourceSkill }), /raw_package_lock_sha256/);

      assert.equal(existsSync(stalePath), true);
      const okSourceZip = makeZip({
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        files: { 'autoskill/app/new.mts': sha256(keepBytes) },
        deleted_files: ['autoskill/app/obsolete.mts'],
      }, [{ name: 'autoskill/app/new.mts', data: keepBytes }]);
      const sourceRes = applyPatchZip(okSourceZip, { skillDir: sourceSkill });
      assert.equal(sourceRes.status, 'applied');
      assert.equal(existsSync(stalePath), false);
      assert.equal(existsSync(join(sourceSkill, 'app', 'new.mts')), true);

      const bundleRoot = join(dir, 'bundle');
      const bundleSkill = join(bundleRoot, 'autoskill');
      mkdirSync(join(bundleSkill, 'app'), { recursive: true });
      writeFileSync(join(bundleRoot, 'package.json'), JSON.stringify({ name: 'autoskill', version: '1.0.0' }));
      writeFileSync(join(bundleSkill, 'SKILL.md'), '# skill');
      const bundleStale = join(bundleSkill, 'app', 'old.mts');
      writeFileSync(bundleStale, 'old');
      const okBundleZip = makeZip({
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        files: { 'autoskill/app/new.mts': sha256(keepBytes) },
        deleted_files: ['autoskill/app/old.mts'],
      }, [{ name: 'autoskill/app/new.mts', data: keepBytes }]);
      applyPatchZip(okBundleZip, { skillDir: bundleSkill });
      assert.equal(existsSync(bundleStale), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('projects.mts: listProjects reports missing TOTP-only secrets', async () => {
    await withTempWorkspace((root) => {
      projects.createProject('TOTP项目', 'https://totp.example.test', '安全', 'totp-proj', root);
      projects.saveCases('totp-proj', [
        makeApiCase('TC-API-OTP', { headers: { 'X-Otp': `${'$'}{TOTP:ONLY_TOTP_SECRET}` } }),
      ], { root });
      const row = projects.listProjects(root).find((p) => p.id === 'totp-proj');
      assert.ok(row);
      assert.deepEqual(row.missing_secrets, ['ONLY_TOTP_SECRET']);
    });
  });

  void it('project-materials.mts: rejects symlinked intermediate directories in fileFor and writeKnowledge', async () => {
    await withTempWorkspace((root) => {
      const outside = mkdtempSync(join(tmpdir(), 'as-outside-r3-'));
      try {
        writeFileSync(join(outside, 'secret.md'), '# outside secret');
        projects.createProject('资料安全', 'https://mat.example.test', '安全', 'mat-proj', root);
        const projDir = projects.projectPath('mat-proj', root);
        const knowledgeDir = join(projDir, 'knowledge');
        mkdirSync(knowledgeDir, { recursive: true });
        symlinkSync(outside, join(knowledgeDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

        assert.throws(() => projectMaterials.fileFor('mat-proj', 'knowledge', 'knowledge/linked/secret.md', { root }), /不存在/);
        assert.throws(() => projectMaterials.writeKnowledge('mat-proj', 'knowledge/linked/pwn.md', '# pwn', null, root), /路径无效/);
        assert.equal(existsSync(join(outside, 'pwn.md')), false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  void it('run-settlement.mts: non-numeric waitSeconds does not spin on NaN deadline', async () => {
    await withTempWorkspace(async (root) => {
      projects.createProject('结算项目', 'https://settle.example.test', '测试', 'settle-proj', root);
      const ts = database.now();
      database.execute(
        `INSERT INTO runs (id, project_id, engine, status, created_at, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ['run-wait-nan', 'settle-proj', 'playwright', 'Running', ts, ts],
      );
      const started = performance.now();
      const target: Record<string, unknown> = { run_ids: ['run-wait-nan'] };
      const code = await settleRuns(target, 'not-a-number');
      assert.ok(performance.now() - started < 1000);
      assert.equal(typeof code, 'number');
    });
  });

  void it('page-scope.mts: gates entity drilldown params on shared stem or parent namespace', () => {
    assert.equal(isVerticalSubRoute('/users', '/orders?id=123'), false);
    assert.equal(isVerticalSubRoute('/', '/orders?id=123'), false);
    assert.equal(isVerticalSubRoute('/users', '/user-detail?id=123'), true);
    assert.equal(isVerticalSubRoute('/workspace/apps', '/workspace/editor?appId=42'), true);
    assert.equal(isVerticalSubRoute('/workspace/apps', '/admin/orders?id=42'), false);
  });

  void it('runtime-log.mts: compares timestamps with timezone offsets chronologically', async () => {
    await withTempWorkspace((root) => {
      const logDir = join(root, '.local', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'runtime.jsonl'),
        [
          JSON.stringify({ ts: '2026-01-01T07:00:00.000Z', lvl: 'info', cat: 'task', event: 'before' }),
          JSON.stringify({ ts: '2026-01-01T08:00:00.000Z', lvl: 'info', cat: 'task', event: 'after' }),
        ].join('\n') + '\n',
      );
      const result = runtimeLog.readEntries({ since: '2026-01-01T15:30:00+08:00', root });
      assert.deepEqual(result.entries.map((e) => e.event), ['after']);
    });
  });

  void it('plan-coverage.mts: saveCoverageMetadata persists normalized coverage_mode', () => {
    const folder = mkdtempSync(join(tmpdir(), 'as-plancov-r3-'));
    try {
      saveCoverageMetadata(folder, 'proj-1', {
        features: [],
        cases: [],
        out_of_scope: [],
      }, {
        coverage_mode: 'TARGETED',
        visited_routes: ['/users'],
      });
      const saved = readJsonStrict(join(folder, 'coverage.json')) as { coverage_mode?: string; visited_routes?: string[] };
      assert.equal(saved.coverage_mode, 'targeted');
      assert.deepEqual(saved.visited_routes, ['/users']);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  void it('plan-schema.mts & reporting.mts: recognize inline step.expect as an assertion', () => {
    const inlineCase = {
      id: 'TC-UI-INLINE',
      kind: 'ui',
      title: '内联预期',
      module: '订单',
      priority: 'P1',
      preconditions: '已登录',
      steps: ['点击保存'],
      expected: ['显示成功'],
      extensions: {
        functional_design: {
          steps: ['点击保存'],
          expected: ['显示成功'],
        },
        automation: {
          start_url: '/orders',
          actions: [{ action: 'click', expect: { text_contains: '成功' } }],
          assertions: [],
        },
      },
    };
    assert.equal(isSmokeCase(inlineCase), false);
    const assessment = assessScope('proj-1', [inlineCase as unknown as Parameters<typeof assessScope>[1][number]], null);
    assert.equal(assessment.incomplete_ids.includes('TC-UI-INLINE'), false);
  });

  void it('test-scope.mts & task-context.mts: serialize writes atomically without stray .tmp files', async () => {
    await withTempWorkspace((root) => {
      testScope.setScope('scope-proj', [{ title: '条目A', case_id: 'TC-1' }, { title: '条目B', case_id: 'TC-2' }], { root, syncLifecycle: false });
      testScope.tickScope('scope-proj', { designCaseId: 'TC-1', caseId: 'TC-UI-1', runIds: ['run-1'] }, { root });
      const read = testScope.readScope('scope-proj', { root });
      assert.equal(read?.items[0]?.done, 'TC-UI-1');
      assert.equal(read?.items[1]?.done, undefined);
      const scopeFiles = readdirSync(join(root, '.local', 'test-scope'));
      assert.equal(scopeFiles.some((f) => f.endsWith('.tmp')), false);

      const localDir = join(root, '.local');
      taskContext.setTargetUrl(localDir, 'proj-a', 'https://example.com/a');
      taskContext.setTargetUrl(localDir, 'proj-b', 'https://example.com/b');
      assert.equal(taskContext.getTargetUrl(localDir, 'proj-a'), 'https://example.com/a');
      assert.equal(taskContext.getTargetUrl(localDir, 'proj-b'), 'https://example.com/b');
      const targetFiles = readdirSync(join(localDir, 'session-targets'));
      assert.equal(targetFiles.some((f) => f.endsWith('.tmp')), false);
    });
  });

  void it('runner-execute.mts: spawn attaches error handler and rolls back claim when pid is absent', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../skills/autoskill/app/autoskill/runner-execute.mts', import.meta.url)),
      'utf8',
    );
    assert.match(src, /child\.on\('error',/);
    assert.match(src, /if \(typeof child\.pid !== 'number'\)[\s\S]{0,200}rollbackClaimedSpawn/);
  });
});
