#!/usr/bin/env node
// Build the universal cross-platform incremental update package (autoSkill-Incremental.zip).
// Excludes ~245MB vendor binaries (Node/Chrome) and node_modules, packing only
// verified JS/CSS/HTML/Skill/Plugin/Docs files (~1-2MB) with per-file SHA-256 patch-manifest.json.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computePkgDepsDigest,
  isAllowedPatchMember,
  V333_BASELINE_DEPS_LOCK_SHA256,
} from '../skills/autoskill/app/autoskill/patch-update.mts';
import { computeDepsLockDigest } from '../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { packZip } from '../skills/autoskill/app/autoskill/zip.mts';
import { copyPackageDocs, copyTree, ROOT } from './build-windows-bundle.mts';
import { readJson, walkFiles, writeJson } from './lib/fs-utils.mts';
import { sha256Bytes } from './lib/hash.mts';

export const INCREMENTAL_FILENAME = 'autoSkill-Incremental.zip';

interface PackageJson {
  version: string;
  dependencies?: Record<string, string>;
  files?: string[];
  [key: string]: unknown;
}

export function buildIncrementalZip(outputZipPath: string, { sourceRoot = ROOT }: { sourceRoot?: string } = {}) {
  const pkgJson = readJson<PackageJson>(join(sourceRoot, 'package.json'));
  const version = pkgJson.version;
  const lockBytes = readFileSync(join(sourceRoot, 'pnpm-lock.yaml'));
  const rawLockDigest = sha256Bytes(lockBytes);
  const depsLockDigest = computeDepsLockDigest(lockBytes.toString('utf8'));
  const runtimeDepsDigest = computePkgDepsDigest(pkgJson.dependencies);
  // Only omit legacy raw package_lock_sha256 while the locked dependency tree still matches the v3.3.3 baseline;
  // as soon as any npm dependency changes, populate rawLockDigest so legacy v3.3.3/v3.3.4 clients also reject the patch.
  const legacyCompatibleLock = depsLockDigest === V333_BASELINE_DEPS_LOCK_SHA256 ? null : rawLockDigest;
  const stageDir = resolve(dirname(outputZipPath), `_incremental_stage_${process.pid}`);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  try {
    copyTree(join(sourceRoot, 'skills', 'autoskill'), join(stageDir, 'autoskill'));
    cpSync(join(sourceRoot, 'plugin'), join(stageDir, 'plugin'), { recursive: true });
    cpSync(join(sourceRoot, 'locale'), join(stageDir, 'locale'), { recursive: true });
    cpSync(join(sourceRoot, 'icon.svg'), join(stageDir, 'icon.svg'));
    cpSync(join(sourceRoot, 'cordis.patch.yml'), join(stageDir, 'cordis.patch.yml'));
    if (existsSync(join(sourceRoot, 'scripts', 'setup-linux.sh'))) {
      cpSync(join(sourceRoot, 'scripts', 'setup-linux.sh'), join(stageDir, 'setup-linux.sh'));
    }
    copyPackageDocs(stageDir, version);

    const bundlePkg = { ...pkgJson };
    bundlePkg.files = ['plugin', 'autoskill', 'locale', 'icon.svg', 'cordis.patch.yml', 'docs', 'README.md', 'package-manifest.json'];
    Reflect.deleteProperty(bundlePkg, 'scripts');
    writeJson(join(stageDir, 'package.json'), bundlePkg);

    // Remove any local node_modules or vendor if present in checkout
    rmSync(join(stageDir, 'autoskill', 'node_modules'), { recursive: true, force: true });
    rmSync(join(stageDir, 'autoskill', 'vendor'), { recursive: true, force: true });

    const filesInventory: Record<string, string> = {};
    const zipEntries: Array<{ name: string; data: Buffer; mode: number }> = [];
    for (const fullPath of walkFiles(stageDir)) {
      const rel = relative(stageDir, fullPath).replaceAll('\\', '/');
      if (!isAllowedPatchMember(rel)) continue;
      const data = readFileSync(fullPath);
      filesInventory[rel] = sha256Bytes(data);
      zipEntries.push({
        name: rel,
        data,
        mode: statSync(fullPath).mode,
      });
    }

    const patchManifest = {
      format: 1,
      kind: 'autoskill-incremental',
      version,
      package_lock_sha256: legacyCompatibleLock,
      deps_lock_sha256: depsLockDigest,
      runtime_deps_sha256: runtimeDepsDigest,
      raw_package_lock_sha256: rawLockDigest,
      file_count: Object.keys(filesInventory).length,
      files: filesInventory,
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(patchManifest, null, 2)}\n`, 'utf8');
    zipEntries.push({
      name: 'patch-manifest.json',
      data: manifestBytes,
      mode: 0o100644,
    });

    mkdirSync(dirname(resolve(outputZipPath)), { recursive: true });
    const zipBytes = packZip(zipEntries);
    writeFileSync(outputZipPath, zipBytes);

    return {
      file: resolve(outputZipPath).split(/[\\/]/).pop(),
      version,
      file_count: patchManifest.file_count,
      bytes: zipBytes.length,
      sha256: sha256Bytes(zipBytes),
      package_lock_sha256: legacyCompatibleLock,
      deps_lock_sha256: depsLockDigest,
      runtime_deps_sha256: runtimeDepsDigest,
      raw_package_lock_sha256: rawLockDigest,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]): { output: string } {
  let output: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') output = resolve(argv[++i] ?? '');
    else {
      throw new Error(`未知参数：${String(argv[i])}`);
    }
  }
  if (!output) throw new Error('必须指定 --output <zip路径>');
  return { output };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { output } = parseArgs(process.argv.slice(2));
  const summary = buildIncrementalZip(output);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
