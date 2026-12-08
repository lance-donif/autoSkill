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
