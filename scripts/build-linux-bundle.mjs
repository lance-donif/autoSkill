// Assemble a native Linux x64/ARM64 offline bundle. OS shared libraries and DSH are prerequisites.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDepsLockDigest } from '../skills/autoskill/app/autoskill/patch-update.mjs';
import * as common from './build-windows-bundle.mjs';
import { extractTarGz, isInside, ROOT } from './offline-assets.mjs';

export const LINUX_NON_RUNTIME = ['playwright-core/lib/vite'];

export function elfCheck(filePath, arch) {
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

function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results;
}

export function build(assets, output, arch) {
  if (existsSync(output) || isInside(ROOT, output) || isInside(output, assets)) {
    throw new Error('Choose a new output folder outside the repository and assets');
  }
  const recorded = common.checkSources(assets);
  const target = `linux-${arch}`;
  if (recorded.target !== target) {
    throw new Error('Assets target does not match requested architecture');
  }
  const pkgDir = join(output, 'autoskill');
  mkdirSync(output, { recursive: true });
  common.copyTree(join(ROOT, 'skills/autoskill'), pkgDir);
  cpSync(join(ROOT, 'plugin'), join(output, 'plugin'), { recursive: true });
  cpSync(join(ROOT, 'cordis.patch.yml'), join(output, 'cordis.patch.yml'));
  cpSync(join(ROOT, 'scripts/setup-linux.sh'), join(output, 'setup-linux.sh'));
  const config = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  common.copyPackageDocs(output, config.version);
  config.files = ['plugin', 'autoskill', 'cordis.patch.yml', 'setup-linux.sh', 'docs', 'README.md'];
  Reflect.deleteProperty(config, 'scripts');
  writeFileSync(join(output, 'package.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');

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
  common.installAgentBrowser(assets, recorded, pkgDir, target);

  for (const file of [
    join(vendor, 'node/bin/node'),
    join(vendor, `chrome/chrome-${cft}/chrome`),
    join(vendor, 'agent-browser/agent-browser'),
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

  const files = {};
  const freshHashes = new Map();
  for (const file of walkFiles(vendor)) {
    const digest = common.sha256(file);
    files[relative(vendor, file).replaceAll('\\', '/')] = digest;
    freshHashes.set(file, digest);
  }
  writeFileSync(join(vendor, 'runtime-manifest.json'), JSON.stringify({ files }, null, 1) + '\n', 'utf8');
  const manifest = {
    target,
    autoskill: config.version,
    node: recorded.node_version,
    package_lock_sha256: recorded.package_lock_sha256,
    deps_lock_sha256: computeDepsLockDigest(readFileSync(join(common.ROOT, 'package-lock.json'))),
    chrome_for_testing: recorded.chrome_version,
    agent_browser: recorded.agent_browser_version,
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
  writeFileSync(join(pkgDir, 'offline-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  common.writePackageManifest(output, { freshHashes });
  return manifest;
}

function parseArgs(argv) {
  const opts = { assets: null, output: null, arch: null, zip: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--assets') opts.assets = resolve(argv[++i]);
    else if (argv[i] === '--output') opts.output = resolve(argv[++i]);
    else if (argv[i] === '--arch') opts.arch = argv[++i];
    else if (argv[i] === '--zip') opts.zip = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.assets || !opts.output || !['x64', 'arm64'].includes(opts.arch)) {
    throw new Error('必须指定 --assets, --output 和 --arch (x64|arm64)');
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const manifest = build(args.assets, args.output, args.arch);
  const result = { target: manifest.target, autoskill: manifest.autoskill, runtime_files: manifest.runtime_files };
  if (args.zip) {
    result.zip = common.zipFolder(args.output, join(dirname(args.output), `autoSkill-Linux-${args.arch}-Offline.zip`));
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
