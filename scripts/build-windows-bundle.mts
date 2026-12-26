// Maintainer-only: assemble the Windows x64 offline package from assets fetched by fetch-windows-assets.mjs.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeDepsLockDigest } from '../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { openZip, packZip } from '../skills/autoskill/app/autoskill/zip.mts';
import { readJson, walkFiles as walkDirFiles, writeJson } from './lib/fs-utils.mts';
import { extractTarGz, isInside, ROOT, sha256, sha256Bytes } from './offline-assets.mts';

export { ROOT, sha256 };

const SKILL = join(ROOT, 'skills', 'autoskill');
export const LOCALES = ['en-US.pak', 'zh-CN.pak'];
export const CHROME_DROP = [
  'setup.exe', 'elevation_service.exe', 'elevated_tracing_service.exe', 'notification_helper.exe',
  'chrome_proxy.exe', 'chrome_pwa_launcher.exe', 'chrome_wer.dll', 'PrivacySandboxAttestationsPreloaded',
  'MEIPreload', 'first_party_sets.db',
];
const SKIP_NAMES = new Set(['__pycache__', 'workspace', '.local']);
const SKIP_SUFFIXES = new Set(['.pyc', '.pyo']);

interface SourceAssetItem {
  file: string;
  sha256: string;
  [key: string]: unknown;
}

interface NpmPackageEntry {
  name: string;
  version: string;
  file: string;
  sha256: string;
  integrity?: string;
  package_path?: string;
}

interface DownloadSources {
  target: string;
  node_version: string;
  chrome_version: string;
  package_lock_sha256: string;
  sources: Record<string, SourceAssetItem>;
  packages?: NpmPackageEntry[];
  [key: string]: unknown;
}

interface PackageJsonMeta {
  version: string;
  files?: string[];
  [key: string]: unknown;
}

interface InstalledNpmPackage {
  name: string;
  version: string;
  file: string;
  sha256: string;
}

interface ZipResult {
  file: string;
  bytes: number;
  sha256: string;
}

const MAX_TRUSTED_ARCHIVE_ENTRY_BYTES = 1024 * 1024 * 1024;

export function unzipArchive(archive: string, destination: string): void {
  const destResolved = resolve(destination);
  mkdirSync(destResolved, { recursive: true });
  const zip = openZip(archive, { maxEntryBytes: MAX_TRUSTED_ARCHIVE_ENTRY_BYTES });
  try {
    for (const entry of zip.entries()) {
      const target = resolve(destResolved, entry.filename);
      if (!isInside(destResolved, target)) {
        throw new Error(`Unsafe archive member: ${entry.filename}`);
      }
      if (entry.isDir) {
        mkdirSync(target, { recursive: true });
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, zip.read(entry.filename));
      const mode = (entry.externalAttr >>> 16) & 0o777;
      if (mode && process.platform !== 'win32') {
        chmodSync(target, mode);
      }
    }
  } finally {
    zip.close();
  }
}

export function copyTree(source: string, destination: string): void {
  const rootSrc = resolve(source);
  cpSync(rootSrc, destination, {
    recursive: true,
    filter: (src: string) => {
      const rel = relative(rootSrc, src);
      if (!rel) return true;
      const parts = rel.split(/[\\/]/);
      const name = parts.at(-1) ?? '';
      if (SKIP_NAMES.has(name)) return false;
      if (parts.length === 1 && (name === 'data' || name === 'vendor')) return false;
      return !SKIP_SUFFIXES.has(name.slice(name.lastIndexOf('.')));
    },
  });
}

export function copyPackageDocs(output: string, version: string): void {
  cpSync(join(ROOT, 'docs'), join(output, 'docs'), { recursive: true });
  let readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  readme = readme.replaceAll('](skills/autoskill/', '](autoskill/');
  readme = readme.replaceAll('](reports/', `](https://github.com/lance-donif/autoSkill/blob/v${version}/reports/`);
  writeFileSync(join(output, 'README.md'), readme, 'utf8');
}

function walkFiles(dir: string): string[] {
  return walkDirFiles(dir, { ignoreMissing: false });
}

export function writePackageManifest(
  output: string,
  { freshHashes = null, hashFn = sha256 }: { freshHashes?: Map<string, string> | null; hashFn?: (filePath: string) => string } = {},
): void {
  const pkgPath = join(output, 'package.json');
  const config = readJson<PackageJsonMeta>(pkgPath);
  config.files = (config.files || []).filter((name) => name !== 'autoskill-upgrade.py');
  if (!config.files.includes('package-manifest.json')) {
    config.files.push('package-manifest.json');
  }
  writeJson(pkgPath, config);
  const hashMap = freshHashes || new Map<string, string>();
  const manifestFile = resolve(output, 'package-manifest.json');
  const inventory: Record<string, string> = {};
  for (const file of walkFiles(output)) {
    if (resolve(file) === manifestFile) continue;
    const rel = relative(output, file).replaceAll('\\', '/');
    inventory[rel] = hashMap.get(file) ?? hashFn(file);
  }
  writeFileSync(
    manifestFile,
    JSON.stringify({ format: 1, version: config.version, files: inventory }, null, 2) + '\n',
    'utf8',
  );
}

export function checkSources(assets: string): DownloadSources {
  const recorded = readJson<DownloadSources>(join(assets, 'download-sources.json'));
  if (recorded.package_lock_sha256 !== sha256(join(ROOT, 'pnpm-lock.yaml'))) {
    throw new Error('Assets do not match pnpm-lock.yaml; fetch the packages again');
  }
  const folders: Record<string, string> = { node: 'node', chrome: 'chrome' };
  for (const [key, folder] of Object.entries(folders)) {
    const item = recorded.sources[key];
    if (!item || sha256(join(assets, folder, item.file)) !== item.sha256) {
      throw new Error(`Downloaded archive changed since it was fetched: ${item?.file ?? key}`);
    }
  }
  for (const pkg of recorded.packages || []) {
    const tarball = join(assets, 'npm', pkg.file);
    const bytes = readFileSync(tarball);
    if (sha256Bytes(bytes) !== pkg.sha256) {
      throw new Error(`npm package changed since it was fetched: ${pkg.file}`);
    }
    if (!pkg.integrity?.startsWith('sha512-')) {
      throw new Error(`npm package missing sha512 integrity: ${pkg.file}`);
    }
    const actualSri = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    if (actualSri !== pkg.integrity) {
      throw new Error(`npm package integrity mismatch: ${pkg.file}`);
    }
  }
  return recorded;
}

export function installNpmPackages(
  assets: string,
  recorded: { packages?: NpmPackageEntry[]; [key: string]: unknown },
  nodeModulesDir: string,
): InstalledNpmPackage[] {
  const packages: InstalledNpmPackage[] = [];
  mkdirSync(nodeModulesDir, { recursive: true });
  for (const entry of recorded.packages || []) {
    if (entry.name.toLowerCase().includes('telemetry')) {
      throw new Error(`Telemetry dependency found: ${entry.name}`);
    }
    const tarball = join(assets, 'npm', entry.file);
    const pkgPath = entry.package_path ?? '';
    const resolvedNodeModules = resolve(nodeModulesDir);
    const dest = resolve(resolvedNodeModules, '..', pkgPath);
    const sameAsRoot = process.platform === 'win32'
      ? dest.toLowerCase() === resolvedNodeModules.toLowerCase()
      : dest === resolvedNodeModules;
    if (!isInside(resolvedNodeModules, dest) || sameAsRoot) {
      throw new Error(`Unsafe package destination: ${pkgPath}`);
    }
    extractTarGz(tarball, dest, { stripComponents: 1 });
    packages.push({
      name: entry.name,
      version: entry.version,
      file: entry.file,
      sha256: entry.sha256,
    });
  }
  return packages;
}

export function pruneChromeLocales(chromeDir: string): void {
  const locales = join(chromeDir, 'locales');
  for (const name of LOCALES) {
    if (!existsSync(join(locales, name))) {
      throw new Error('Chrome does not contain the required English and Chinese locales');
    }
  }
  for (const entry of readdirSync(locales)) {
    if (entry.endsWith('.pak') && !LOCALES.includes(entry)) {
      unlinkSync(join(locales, entry));
    }
  }
}

export function pruneNodeRuntime(nodeDir: string, target: string): void {
  if (!existsSync(nodeDir)) return;
  if (target === 'windows-x64') {
    const keep = new Set(['node.exe', 'LICENSE']);
    for (const entry of readdirSync(nodeDir)) {
      if (!keep.has(entry)) {
        rmSync(join(nodeDir, entry), { recursive: true, force: true });
      }
    }
    return;
  }
  const keepTop = new Set(['bin', 'LICENSE']);
  for (const entry of readdirSync(nodeDir)) {
    if (!keepTop.has(entry)) {
      rmSync(join(nodeDir, entry), { recursive: true, force: true });
    }
  }
  const binDir = join(nodeDir, 'bin');
  if (existsSync(binDir)) {
    for (const entry of readdirSync(binDir)) {
      if (entry !== 'node') {
        rmSync(join(binDir, entry), { recursive: true, force: true });
      }
    }
  }
}

const ORT_DROP_RE = /(?:\.map$|\.(?:jsep|asyncify|jspi)\.|^ort\.(?:all|webgl|webgpu|bundle|wasm)\.|^ort\.(?:min\.)?m?js$)/;

export function pruneNodeModules(nodeModulesDir: string, { extraDrop = [] }: { extraDrop?: string[] } = {}): void {
  const dropPatterns = [
    join('playwright-core', 'lib', 'vite'),
    join('playwright-core', 'types'),
    '@types',
    ...extraDrop,
  ];
  for (const rel of dropPatterns) {
    const target = join(nodeModulesDir, rel);
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  }
  // Drop browser-only ONNX Runtime WASM/WebGL/WebGPU bundles while preserving Node CPU WASM runtime.
  const ortDist = join(nodeModulesDir, 'onnxruntime-web', 'dist');
  if (existsSync(ortDist)) {
    for (const entry of readdirSync(ortDist)) {
      if (ORT_DROP_RE.test(entry)) {
        rmSync(join(ortDist, entry), { recursive: true, force: true });
      }
    }
    const hasWasm = readdirSync(ortDist).some((f) => f.endsWith('.wasm'));
    if (!hasWasm) throw new Error('onnxruntime-web/dist is missing .wasm files');
  }
  // Drop TypeScript declarations and source maps not needed at runtime.
  for (const file of walkFiles(nodeModulesDir)) {
    if (file.endsWith('.map') || file.endsWith('.d.ts') || file.endsWith('.d.mts') || file.endsWith('.d.cts')) {
      unlinkSync(file);
    }
  }
}

export function smokeTest(pkgDir: string, target: string): void {
  const nodeExe = target === 'windows-x64'
    ? join(pkgDir, 'vendor', target, 'node', 'node.exe')
    : join(pkgDir, 'vendor', target, 'node', 'bin', 'node');
  const script = `
await import('playwright-core');
await import('onnxruntime-web');
await import('koffi');
await import('ajv/dist/2020.js');
await import('undici');
await import('tough-cookie');
await import('pngjs');
await import('jpeg-js');
const appUrl = new URL('./app/autoskill/main.mts', import.meta.url).href;
await import(appUrl);
console.log(appUrl);
`;
  const checkFile = join(pkgDir, '__bundle_smoke__.mjs');
  writeFileSync(checkFile, script, 'utf8');
  try {
    const done = spawnSync(nodeExe, [checkFile], {
      cwd: pkgDir,
      env: { SystemRoot: process.env.SystemRoot || 'C:/WINDOWS', PATH: '' },
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    if (done.status !== 0) {
      throw new Error(`Packaged runtime cannot start app: ${(done.stderr || done.stdout || '').slice(-400)}`);
    }
  } finally {
    if (existsSync(checkFile)) unlinkSync(checkFile);
  }
}

export function pluginCheck(output: string): void {
  const node = process.execPath;
  const code = `const m = await import(process.argv[1]); const s = m.runtimeSpec();
const draft = await import(m.skillAppModuleUrl('browser-draft.mts', m.SKILL_DIR));
if (typeof draft.assertFormalBrowserWriteAllowed !== 'function') throw new Error('missing assertFormalBrowserWriteAllowed');
console.log(JSON.stringify({skill: m.SKILL_DIR, node: s.node, bundled: s.bundled}));`;
  const url = pathToFileURL(resolve(output, 'plugin', 'index.mts')).href;
  const env = { ...process.env };
  Reflect.deleteProperty(env, 'AUTOSKILL_DEV_NODE');
  const done = spawnSync(node, ['--input-type=module', '-e', code, url], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const found = done.status === 0 && done.stdout.trim()
    ? (JSON.parse(done.stdout) as { skill: string; node: string; bundled: string })
    : null;
  if (!found || found.node !== found.bundled || !isInside(output, found.skill)) {
    throw new Error(`Packaged DSH plugin cannot find packaged runtime: ${(done.stderr || done.stdout || '').slice(-400)}`);
  }
}

function peCheck(filePath: string): void {
  const header = readFileSync(filePath).subarray(0, 2);
  if (header.toString('ascii') !== 'MZ') {
    throw new Error(`Not a Windows executable: ${filePath}`);
  }
}

export function build(assets: string, output: string) {
  if (existsSync(output)) throw new Error('Output folder already exists; choose a new one');
  if (isInside(ROOT, output) || isInside(output, assets)) {
    throw new Error('Build outside the repository and outside the assets folder');
  }
  const recorded = checkSources(assets);
  if (recorded.target !== 'windows-x64') {
    throw new Error('Assets target does not match Windows x64');
  }
  const pkgDir = join(output, 'autoskill');
  mkdirSync(output, { recursive: true });
  copyTree(SKILL, pkgDir);
  cpSync(join(ROOT, 'plugin'), join(output, 'plugin'), { recursive: true });
  cpSync(join(ROOT, 'locale'), join(output, 'locale'), { recursive: true });
  cpSync(join(ROOT, 'icon.svg'), join(output, 'icon.svg'));
  cpSync(join(ROOT, 'cordis.patch.yml'), join(output, 'cordis.patch.yml'));
  const pkgJson = readJson<PackageJsonMeta>(join(ROOT, 'package.json'));
  copyPackageDocs(output, pkgJson.version);
  pkgJson.files = ['plugin', 'autoskill', 'locale', 'icon.svg', 'cordis.patch.yml', 'docs', 'README.md'];
  Reflect.deleteProperty(pkgJson, 'scripts');
  writeJson(join(output, 'package.json'), pkgJson);

  const target = 'windows-x64';
  const vendor = join(pkgDir, 'vendor', target);
  mkdirSync(vendor, { recursive: true });

  const nodeExtractDir = join(vendor, '_node_tmp');
  const nodeSrc = recorded.sources.node;
  if (!nodeSrc) throw new Error('Missing node source metadata');
  unzipArchive(join(assets, 'node', nodeSrc.file), nodeExtractDir);
  const innerDir = readdirSync(nodeExtractDir).find((name) => statSync(join(nodeExtractDir, name)).isDirectory());
  if (!innerDir) throw new Error('Extracted node archive contains no directory');
  cpSync(join(nodeExtractDir, innerDir), join(vendor, 'node'), { recursive: true });
  rmSync(nodeExtractDir, { recursive: true, force: true });
  pruneNodeRuntime(join(vendor, 'node'), target);

  const nodeModulesDir = join(pkgDir, 'node_modules');
  const packages = installNpmPackages(assets, recorded, nodeModulesDir);
  pruneNodeModules(nodeModulesDir);

  const chromeSrc = recorded.sources.chrome;
  if (!chromeSrc) throw new Error('Missing chrome source metadata');
  unzipArchive(join(assets, 'chrome', chromeSrc.file), join(vendor, 'chrome'));
  const chrome = join(vendor, 'chrome', 'chrome-win64');
  pruneChromeLocales(chrome);
  for (const name of CHROME_DROP) {
    const t = join(chrome, name);
    if (existsSync(t)) rmSync(t, { recursive: true, force: true });
  }

  for (const rel of ['node/node.exe', 'chrome/chrome-win64/chrome.exe']) {
    peCheck(join(vendor, rel));
  }
  const koffiNative = join(nodeModulesDir, '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');
  if (!existsSync(koffiNative)) {
    throw new Error(`Missing native koffi addon: ${koffiNative}`);
  }
  peCheck(koffiNative);

  smokeTest(pkgDir, target);
  pluginCheck(output);

  const files: Record<string, string> = {};
  for (const file of walkFiles(vendor)) {
    files[relative(vendor, file).replaceAll('\\', '/')] = sha256(file);
  }
  writeJson(join(vendor, 'runtime-manifest.json'), { files }, { indent: 1 });
  const manifest = {
    target: 'Windows 10/11 x64',
    autoskill: pkgJson.version,
    node: recorded.node_version,
    package_lock_sha256: recorded.package_lock_sha256,
    deps_lock_sha256: computeDepsLockDigest(readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8')),
    chrome_for_testing: recorded.chrome_version,
    packages,
    sources: recorded.sources,
    network_install: false,
    telemetry: false,
    auto_update: false,
    runtime_files: Object.keys(files).length,
  };
  writeJson(join(pkgDir, 'offline-manifest.json'), manifest);
  writePackageManifest(output);
  return manifest;
}

export function zipFolder(folder: string, target: string): ZipResult {
  function* entries() {
    for (const file of walkFiles(folder)) {
      yield {
      name: relative(folder, file).replaceAll('\\', '/'),
      data: readFileSync(file),
      mode: statSync(file).mode,
    };
    }
  }
  const bytes = packZip(entries(), { compressLevel: 1, deterministic: true });
  writeFileSync(target, bytes);
  return { file: target.split(/[\\/]/).pop() ?? '', bytes: bytes.length, sha256: sha256Bytes(bytes) };
}

function parseArgs(argv: string[]): { assets: string; output: string; zip: boolean } {
  const opts: { assets: string | null; output: string | null; zip: boolean } = { assets: null, output: null, zip: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assets') opts.assets = resolve(argv[++i] ?? '');
    else if (arg === '--output') opts.output = resolve(argv[++i] ?? '');
    else if (arg === '--zip') opts.zip = true;
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!opts.assets || !opts.output) throw new Error('必须指定 --assets 和 --output');
  return { assets: opts.assets, output: opts.output, zip: opts.zip };
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  const manifest = build(args.assets, args.output);
  const folderBytes = walkFiles(args.output).reduce((s, f) => s + statSync(f).size, 0);
  const summary: {
    autoskill: string;
    node: string;
    chrome_for_testing: string;
    runtime_files: number;
    folder_mb: number;
    zip?: ZipResult;
  } = {
    autoskill: manifest.autoskill,
    node: manifest.node,
    chrome_for_testing: manifest.chrome_for_testing,
    runtime_files: manifest.runtime_files,
    folder_mb: Math.round(folderBytes / 1e5) / 10,
  };
  if (args.zip) {
    summary.zip = zipFolder(args.output, join(dirname(args.output), 'autoSkill-Windows-x64-Offline.zip'));
  }
  process.stdout.write(JSON.stringify(summary, null, 1) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
