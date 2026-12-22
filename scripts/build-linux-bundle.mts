// Assemble a native Linux x64/ARM64 offline bundle. OS shared libraries and DSH are prerequisites.
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDepsLockDigest } from '../skills/autoskill/app/autoskill/pnpm-lock.mts';
import * as common from './build-windows-bundle.mts';
import { readJson, walkFiles as walkDirFiles, writeJson } from './lib/fs-utils.mts';
import { extractTarGz, isInside, ROOT } from './offline-assets.mts';

export const LINUX_NON_RUNTIME = ['playwright-core/lib/vite'];

interface PackageJsonMeta {
  version: string;
  files?: string[];
  [key: string]: unknown;
}

export function elfCheck(filePath: string, arch: string): void {
  const header = readFileSync(filePath).subarray(0, 20);
  const expectedMachine = arch === 'arm64' ? 183 : 62;
  const isElf64Le = header[0] === 0x7f
    && header[1] === 0x45
    && header[2] === 0x4c
    && header[3] === 0x46
    && header[4] === 2
    && header[5] === 1;
  const machine = header.length >= 20 ? header.readUInt16LE(18) : 0;
  if (!isElf64Le || machine !== expectedMachine) {
    throw new Error(`Wrong ELF architecture: ${filePath}`);
  }
  if (process.platform !== 'win32') {
    chmodSync(filePath, 0o755);
  }
}

function walkFiles(dir: string): string[] {
  return walkDirFiles(dir, { ignoreMissing: false });
}

export function build(assets: string, output: string, arch: string) {
  if (existsSync(output) || isInside(ROOT, output) || isInside(output, assets)) {
    throw new Error('Choose a new output folder outside the repository and assets');
  }
  const recorded = common.checkSources(assets) as {
    target: string;
    node_version: string;
    package_lock_sha256: string;
    chrome_version: string;
    sources: { node: { file: string }; chrome: { file: string }; [key: string]: unknown };
    [key: string]: unknown;
  };
  const target = `linux-${arch}`;
  if (recorded.target !== target) {
    throw new Error('Assets target does not match requested architecture');
  }
  const pkgDir = join(output, 'autoskill');
  mkdirSync(output, { recursive: true });
  common.copyTree(join(ROOT, 'skills/autoskill'), pkgDir);
  cpSync(join(ROOT, 'plugin'), join(output, 'plugin'), { recursive: true });
  cpSync(join(ROOT, 'locale'), join(output, 'locale'), { recursive: true });
  cpSync(join(ROOT, 'icon.svg'), join(output, 'icon.svg'));
  cpSync(join(ROOT, 'cordis.patch.yml'), join(output, 'cordis.patch.yml'));
  cpSync(join(ROOT, 'scripts/setup-linux.sh'), join(output, 'setup-linux.sh'));
  const config = readJson<PackageJsonMeta>(join(ROOT, 'package.json'));
  common.copyPackageDocs(output, config.version);
  config.files = ['plugin', 'autoskill', 'locale', 'icon.svg', 'cordis.patch.yml', 'setup-linux.sh', 'docs', 'README.md'];
  Reflect.deleteProperty(config, 'scripts');
  writeJson(join(output, 'package.json'), config);

  const vendor = join(pkgDir, 'vendor', target);
  mkdirSync(vendor, { recursive: true });
  extractTarGz(join(assets, 'node', recorded.sources.node.file), join(vendor, 'node'), { stripComponents: 1 });
  common.pruneNodeRuntime(join(vendor, 'node'), target);

  const nodeModulesDir = join(pkgDir, 'node_modules');
  const packages = common.installNpmPackages(assets, recorded, nodeModulesDir);
  common.pruneNodeModules(nodeModulesDir, { extraDrop: LINUX_NON_RUNTIME });

  const cft = arch === 'arm64' ? 'linux-arm64' : 'linux64';
  common.unzipArchive(join(assets, 'chrome', recorded.sources.chrome.file), join(vendor, 'chrome'));
  common.pruneChromeLocales(join(vendor, 'chrome', `chrome-${cft}`));

  for (const file of [
    join(vendor, 'node/bin/node'),
    join(vendor, `chrome/chrome-${cft}/chrome`),
  ]) {
    elfCheck(file, arch);
  }
  const koffiNative = join(nodeModulesDir, '@koromix', `koffi-linux-${arch}`, `linux_${arch}`, 'koffi.node');
  if (!existsSync(koffiNative)) {
    throw new Error(`Missing native koffi addon: ${koffiNative}`);
  }
  elfCheck(koffiNative, arch);

  if (process.platform !== 'win32') {
    chmodSync(join(pkgDir, 'autoskill'), 0o755);
    chmodSync(join(output, 'setup-linux.sh'), 0o755);
  }
  common.smokeTest(pkgDir, target);
  common.pluginCheck(output);

  const files: Record<string, string> = {};
  const freshHashes = new Map<string, string>();
  for (const file of walkFiles(vendor)) {
    const digest = common.sha256(file);
    files[relative(vendor, file).replaceAll('\\', '/')] = digest;
    freshHashes.set(file, digest);
  }
  writeJson(join(vendor, 'runtime-manifest.json'), { files }, { indent: 1 });
  const manifest = {
    target,
    autoskill: config.version,
    node: recorded.node_version,
    package_lock_sha256: recorded.package_lock_sha256,
    deps_lock_sha256: computeDepsLockDigest(readFileSync(join(common.ROOT, 'pnpm-lock.yaml'), 'utf8')),
    chrome_for_testing: recorded.chrome_version,
    packages,
    sources: recorded.sources,
    network_install: false,
    telemetry: false,
    auto_update: false,
    runtime_files: Object.keys(files).length,
    system_dependencies_bundled: false,
    glibc_minimum_runtime: '2.28',
    uos_hardware_verified: false,
    browser_compatibility: 'Chrome requires system shared libraries; older UOS may need its own Chromium',
  };
  writeJson(join(pkgDir, 'offline-manifest.json'), manifest);
  common.writePackageManifest(output, { freshHashes });
  return manifest;
}

interface BuildLinuxArgs {
  assets: string;
  output: string;
  arch: 'x64' | 'arm64';
  zip: boolean;
}

function parseArgs(argv: string[]): BuildLinuxArgs {
  let assets: string | null = null;
  let output: string | null = null;
  let arch: string | null = null;
  let zip = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assets') assets = resolve(argv[++i] ?? '');
    else if (arg === '--output') output = resolve(argv[++i] ?? '');
    else if (arg === '--arch') arch = argv[++i] ?? null;
    else if (arg === '--zip') zip = true;
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!assets || !output || (arch !== 'x64' && arch !== 'arm64')) {
    throw new Error('必须指定 --assets, --output 和 --arch (x64|arm64)');
  }
  return { assets, output, arch, zip };
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  const manifest = build(args.assets, args.output, args.arch);
  const result: {
    target: string;
    autoskill: string;
    runtime_files: number;
    zip?: ReturnType<typeof common.zipFolder>;
  } = { target: manifest.target, autoskill: manifest.autoskill, runtime_files: manifest.runtime_files };
  if (args.zip) {
    result.zip = common.zipFolder(args.output, join(dirname(args.output), `autoSkill-Linux-${args.arch}-Offline.zip`));
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
