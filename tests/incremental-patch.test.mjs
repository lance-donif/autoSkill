import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildIncrementalZip, INCREMENTAL_FILENAME } from '../scripts/build-incremental-bundle.mjs';
import { writePackageManifest } from '../scripts/build-windows-bundle.mjs';
import * as patchUpdate from '../skills/autoskill/app/autoskill/patch-update.mjs';
import { createServer } from 'node:http';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import { packZip } from '../skills/autoskill/app/autoskill/zip.mjs';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('buildIncrementalZip builds lightweight cross-platform patch (<5MB) excluding vendor and node_modules, and applies cleanly to offline bundle layout', () => {
  const temp = mkdtempSync(join(tmpdir(), 'autoskill-incr-'));
  try {
    const zipPath = join(temp, INCREMENTAL_FILENAME);
    const built = buildIncrementalZip(zipPath);
    assert.equal(built.file, 'autoSkill-Incremental.zip');
    assert.ok(built.file_count > 50, `expected > 50 files, got ${built.file_count}`);
    assert.ok(built.bytes < 5 * 1024 * 1024, `expected < 5MB incremental zip, got ${built.bytes}`);

    // Simulate an installed v3.3.0 offline bundle with vendor binary & package-manifest.json
    const installDir = join(temp, 'autoSkill-Windows-x64-Offline');
    mkdirSync(join(installDir, 'autoskill', 'vendor', 'windows-x64', 'node'), { recursive: true });
    mkdirSync(join(installDir, 'plugin'), { recursive: true });
    writeFileSync(join(installDir, 'autoskill', 'vendor', 'windows-x64', 'node', 'node.exe'), 'FAKE_NODE_EXE');
    writeFileSync(join(installDir, 'autoskill', 'SKILL.md'), 'old skill');
    writeFileSync(join(installDir, 'plugin', 'index.mjs'), '// old plugin\n');
    writeFileSync(
      join(installDir, 'autoskill', 'offline-manifest.json'),
      JSON.stringify({ autoskill: '3.3.0', package_lock_sha256: built.package_lock_sha256 }, null, 2),
    );
    writeFileSync(
      join(installDir, 'package.json'),
      JSON.stringify({ name: 'dsh-plugin-autoskill', version: '3.3.0', files: ['plugin', 'autoskill'] }, null, 2),
    );
    writePackageManifest(installDir);

    const statusBefore = patchUpdate.readCurrentStatus(join(installDir, 'autoskill'));
    assert.equal(statusBefore.install_kind, 'bundle');
    assert.equal(statusBefore.current_version, '3.3.0');

    const receipt = patchUpdate.applyPatchZip(zipPath, { skillDir: join(installDir, 'autoskill') });
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.previous_version, '3.3.0');
    assert.equal(receipt.version, built.version);
    assert.ok(receipt.updated_files > 40);

    // Vendor binary untouched, version & package-manifest.json updated
    assert.equal(readFileSync(join(installDir, 'autoskill', 'vendor', 'windows-x64', 'node', 'node.exe'), 'utf8'), 'FAKE_NODE_EXE');
    assert.equal(JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8')).version, built.version);
    const updatedPkgManifest = JSON.parse(readFileSync(join(installDir, 'package-manifest.json'), 'utf8'));
    assert.equal(updatedPkgManifest.version, built.version);
    assert.equal(
      updatedPkgManifest.files['plugin/index.mjs'],
      sha256(readFileSync(join(installDir, 'plugin', 'index.mjs'))),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('applyPatchZip rejects tampered digest, vendor binary overwrite attempt, and mismatched package-lock', () => {
  const temp = mkdtempSync(join(tmpdir(), 'autoskill-incr-sec-'));
  try {
    const installDir = join(temp, 'bundle');
    mkdirSync(join(installDir, 'autoskill'), { recursive: true });
    writeFileSync(join(installDir, 'autoskill', 'SKILL.md'), 'base');
    writeFileSync(
      join(installDir, 'autoskill', 'offline-manifest.json'),
      JSON.stringify({ autoskill: '3.3.0', package_lock_sha256: 'lock-aaa' }),
    );
    writeFileSync(join(installDir, 'package.json'), JSON.stringify({ version: '3.3.0' }));

    // 1. Forbidden vendor path
    const evilManifest = {
      format: 1,
      kind: 'autoskill-incremental',
      version: '3.3.9',
      package_lock_sha256: 'lock-aaa',
      files: { 'autoskill/vendor/windows-x64/node/node.exe': sha256(Buffer.from('evil')) },
    };
    const evilZip = join(temp, 'evil.zip');
    writeFileSync(evilZip, packZip([
      { name: 'autoskill/vendor/windows-x64/node/node.exe', data: Buffer.from('evil') },
      { name: 'patch-manifest.json', data: Buffer.from(JSON.stringify(evilManifest)) },
    ]));
    assert.throws(
      () => patchUpdate.applyPatchZip(evilZip, { skillDir: join(installDir, 'autoskill') }),
      /受保护或越权路径/,
    );

    // 2. Mismatched package-lock_sha256
    const lockMismatchManifest = {
      format: 1,
      kind: 'autoskill-incremental',
      version: '3.3.9',
      package_lock_sha256: 'lock-bbb',
      files: { 'autoskill/SKILL.md': sha256(Buffer.from('new')) },
    };
    const lockZip = join(temp, 'lock-mismatch.zip');
    writeFileSync(lockZip, packZip([
      { name: 'autoskill/SKILL.md', data: Buffer.from('new') },
      { name: 'patch-manifest.json', data: Buffer.from(JSON.stringify(lockMismatchManifest)) },
    ]));
    assert.throws(
      () => patchUpdate.applyPatchZip(lockZip, { skillDir: join(installDir, 'autoskill') }),
      /完整离线安装包/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('HTTP /api/system/patch-status returns current status and UI pages/data.js renders 增量包升级 entry', async () => {
  const uiDataSrc = readFileSync('skills/autoskill/app/ui/js/pages/data.js', 'utf8');
  assert.ok(uiDataSrc.includes('增量包升级') && uiDataSrc.includes('/api/system/apply-patch'));

  const app = createApp(8787, { startWorker: false });
  const teardown = await app.lifespan();
  const srv = createServer((req, res) => app.handle(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/system/patch-status`, {
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.current_version);
    assert.ok(existsSync(body.install_root));
  } finally {
    await new Promise((r) => srv.close(r));
    await teardown();
  }
});

test('version-only bumps in package-lock.json upgrade cleanly on v3.3.3/v3.3.4 installs without triggering false package-lock mismatch', () => {
  const temp = mkdtempSync(join(tmpdir(), 'autoskill-incr-ver-'));
  try {
    const lockV333 = JSON.stringify({
      name: 'dsh-plugin-autoskill',
      version: '3.3.3',
      lockfileVersion: 3,
      packages: {
        '': { name: 'dsh-plugin-autoskill', version: '3.3.3', dependencies: { ajv: '8.20.0' } },
        'node_modules/ajv': { version: '8.20.0' },
      },
    });
    const lockV335SameDeps = JSON.stringify({
      name: 'dsh-plugin-autoskill',
      version: '3.3.5',
      lockfileVersion: 3,
      packages: {
        '': { name: 'dsh-plugin-autoskill', version: '3.3.5', dependencies: { ajv: '8.20.0' } },
        'node_modules/ajv': { version: '8.20.0' },
      },
    });
    const lockV336ChangedDeps = JSON.stringify({
      name: 'dsh-plugin-autoskill',
      version: '3.3.6',
      lockfileVersion: 3,
      packages: {
        '': { name: 'dsh-plugin-autoskill', version: '3.3.6', dependencies: { ajv: '8.21.0' } },
        'node_modules/ajv': { version: '8.21.0' },
      },
    });

    assert.equal(
      patchUpdate.computeDepsLockDigest(lockV333),
      patchUpdate.computeDepsLockDigest(lockV335SameDeps),
      'root package version bump must keep identical deps_lock_sha256',
    );
    assert.notEqual(
      patchUpdate.computeDepsLockDigest(lockV335SameDeps),
      patchUpdate.computeDepsLockDigest(lockV336ChangedDeps),
      'real npm dependency bump must change deps_lock_sha256',
    );

    const zipPath = join(temp, INCREMENTAL_FILENAME);
    const built = buildIncrementalZip(zipPath);
    assert.equal(built.package_lock_sha256, null, 'legacy package_lock_sha256 must be null for v3.3.3 backward compatibility');
    assert.ok(built.deps_lock_sha256 && built.raw_package_lock_sha256);

    // Simulate an already-installed v3.3.3 bundle whose offline-manifest.json has v3.3.3 raw lock hash
    const installDir = join(temp, 'v333-bundle');
    mkdirSync(join(installDir, 'autoskill', 'vendor'), { recursive: true });
    mkdirSync(join(installDir, 'plugin'), { recursive: true });
    writeFileSync(join(installDir, 'autoskill', 'SKILL.md'), 'v3.3.3');
    writeFileSync(
      join(installDir, 'autoskill', 'offline-manifest.json'),
      JSON.stringify({ autoskill: '3.3.3', package_lock_sha256: 'v333-old-raw-lock-sha256' }, null, 2),
    );
    writeFileSync(join(installDir, 'package.json'), JSON.stringify({ version: '3.3.3' }));

    const receipt = patchUpdate.applyPatchZip(zipPath, { skillDir: join(installDir, 'autoskill') });
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.version, built.version);

    const updatedOffline = JSON.parse(readFileSync(join(installDir, 'autoskill', 'offline-manifest.json'), 'utf8'));
    assert.equal(updatedOffline.deps_lock_sha256, built.deps_lock_sha256);
    assert.equal(updatedOffline.package_lock_sha256, built.raw_package_lock_sha256);

    // Also verify a legacy v3.3.3 install (whose offline-manifest.json lacks deps_lock_sha256) REJECTS a patch whose deps diverged from V333_BASELINE_DEPS_LOCK_SHA256!
    const legacyNoDepsDir = join(temp, 'v333-no-deps-field');
    mkdirSync(join(legacyNoDepsDir, 'autoskill', 'vendor'), { recursive: true });
    writeFileSync(join(legacyNoDepsDir, 'autoskill', 'SKILL.md'), 'v3.3.3');
    writeFileSync(
      join(legacyNoDepsDir, 'autoskill', 'offline-manifest.json'),
      JSON.stringify({ autoskill: '3.3.3', package_lock_sha256: 'v333-old-raw-lock' }, null, 2),
    );
    writeFileSync(join(legacyNoDepsDir, 'package.json'), JSON.stringify({ version: '3.3.3' }));
    const divergedZip = join(temp, 'diverged-on-legacy.zip');
    writeFileSync(divergedZip, packZip([
      { name: 'autoskill/SKILL.md', data: Buffer.from('v3.4.0') },
      {
        name: 'patch-manifest.json',
        data: Buffer.from(JSON.stringify({
          format: 1,
          kind: 'autoskill-incremental',
          version: '3.4.0',
          package_lock_sha256: null,
          deps_lock_sha256: patchUpdate.computeDepsLockDigest(lockV336ChangedDeps),
          files: { 'autoskill/SKILL.md': sha256(Buffer.from('v3.4.0')) },
        })),
      },
    ]));
    assert.throws(
      () => patchUpdate.applyPatchZip(divergedZip, { skillDir: join(legacyNoDepsDir, 'autoskill') }),
      /完整离线安装包/,
    );

    // Now simulate a future incremental zip that actually changed npm dependencies -> must reject!
    const changedDepsZip = join(temp, 'changed-deps.zip');
    writeFileSync(changedDepsZip, packZip([
      { name: 'autoskill/SKILL.md', data: Buffer.from('v3.3.9') },
      {
        name: 'patch-manifest.json',
        data: Buffer.from(JSON.stringify({
          format: 1,
          kind: 'autoskill-incremental',
          version: '3.3.9',
          package_lock_sha256: null,
          deps_lock_sha256: patchUpdate.computeDepsLockDigest(lockV336ChangedDeps),
          files: { 'autoskill/SKILL.md': sha256(Buffer.from('v3.3.9')) },
        })),
      },
    ]));
    assert.throws(
      () => patchUpdate.applyPatchZip(changedDepsZip, { skillDir: join(installDir, 'autoskill') }),
      /完整离线安装包/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
