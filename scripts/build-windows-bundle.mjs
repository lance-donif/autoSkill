// Maintainer-only: assemble the Windows x64 offline package from assets fetched by fetch-windows-assets.mjs.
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
import { computeDepsLockDigest } from '../skills/autoskill/app/autoskill/patch-update.mjs';
import { openZip, packZip } from '../skills/autoskill/app/autoskill/zip.mjs';
import { extractTarGz, isInside, readTarGzEntries, ROOT, sha256, sha256Bytes } from './offline-assets.mjs';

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

export function unzipArchive(archive, destination) {
  const destResolved = resolve(destination);
  mkdirSync(destResolved, { recursive: true });
  const zip = openZip(archive);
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

export function copyTree(source, destination) {
  const rootSrc = resolve(source);
  cpSync(rootSrc, destination, {
    recursive: true,
    filter: (src) => {
      const rel = relative(rootSrc, src);
      if (!rel) return true;
      const parts = rel.split(/[\\/]/);
      const name = parts.at(-1);
      if (SKIP_NAMES.has(name)) return false;
      if (parts.length === 1 && (name === 'data' || name === 'vendor')) return false;
      return !SKIP_SUFFIXES.has(name.slice(name.lastIndexOf('.')));
    },
  });
}

export function copyPackageDocs(output, version) {
  cpSync(join(ROOT, 'docs'), join(output, 'docs'), { recursive: true });
  let readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  readme = readme.replaceAll('](skills/autoskill/', '](autoskill/');
  readme = readme.replaceAll('](reports/', `](https://github.com/lance-donif/autoSkill/blob/v${version}/reports/`);
  writeFileSync(join(output, 'README.md'), readme, 'utf8');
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

export function writePackageManifest(output, { freshHashes = null, hashFn = sha256 } = {}) {
  const pkgPath = join(output, 'package.json');
  const config = JSON.parse(readFileSync(pkgPath, 'utf8'));
  config.files = (config.files || []).filter((name) => name !== 'autoskill-upgrade.py');
  if (!config.files.includes('package-manifest.json')) {
    config.files.push('package-manifest.json');
  }
  writeFileSync(pkgPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  const hashMap = freshHashes || new Map();
  const manifestFile = resolve(output, 'package-manifest.json');
  const inventory = {};
  for (const file of walkFiles(output)) {
    if (resolve(file) === manifestFile) continue;
    const rel = relative(output, file).replaceAll('\\', '/');
    inventory[rel] = hashMap.has(file) ? hashMap.get(file) : hashFn(file);
  }
  writeFileSync(
    manifestFile,
    JSON.stringify({ format: 1, version: config.version, files: inventory }, null, 2) + '\n',
    'utf8',
  );
}

export function checkSources(assets) {
  const recorded = JSON.parse(readFileSync(join(assets, 'download-sources.json'), 'utf8'));
  if (recorded.package_lock_sha256 !== sha256(join(ROOT, 'package-lock.json'))) {
    throw new Error('Assets do not match package-lock.json; fetch the packages again');
  }
  const folders = { node: 'node', chrome: 'chrome', agent_browser: 'agent-browser' };
  if (recorded.sources.agent_browser_native) {
    folders.agent_browser_native = 'agent-browser';
  }
  for (const [key, folder] of Object.entries(folders)) {
    const item = recorded.sources[key];
    if (sha256(join(assets, folder, item.file)) !== item.sha256) {
      throw new Error(`Downloaded archive changed since it was fetched: ${item.file}`);
    }
  }
  for (const pkg of recorded.packages || []) {
    if (sha256(join(assets, 'npm', pkg.file)) !== pkg.sha256) {
      throw new Error(`npm package changed since it was fetched: ${pkg.file}`);
    }
  }
  return recorded;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function installAgentBrowser(assets, recorded, pkgDir, target) {
  const version = recorded.agent_browser_version;
  const coreFile = join(assets, 'agent-browser', recorded.sources.agent_browser.file);
  const nativeSource = recorded.sources.agent_browser_native;
  const nativeNames = {
    'linux-x64': 'cli-linux-x64-gnu',
    'linux-arm64': 'cli-linux-arm64-gnu',
    'windows-x64': 'cli-win32-x64-msvc',
  };
  const nativeName = target === 'windows-x64' ? 'agent-browser.exe' : 'agent-browser';
  const coreEntries = readTarGzEntries(coreFile);
  const byName = new Map(coreEntries.map((e) => [e.name, e]));
  const meta = JSON.parse(byName.get('package/package.json').data.toString('utf8'));
  if (meta.name !== 'agent-browser' || meta.version !== version) {
    throw new Error('agent-browser core archive does not match its recorded version');
  }
  const guideFiles = {};
  const prefix = 'package/skill-data/core/';
  for (const entry of coreEntries) {
    if (entry.type !== 'file' || !entry.name.startsWith(prefix)) continue;
    const rel = entry.name.slice(prefix.length);
    if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\')) {
      throw new Error(`Unsafe agent-browser guide member: ${entry.name}`);
    }
    guideFiles[rel] = entry.data;
  }
  if (!Object.hasOwn(guideFiles, 'SKILL.md')) {
    throw new Error('agent-browser core guide is missing SKILL.md');
  }
  const licenses = { LICENSE: byName.get('package/LICENSE').data };
  for (const entry of coreEntries) {
    if (entry.type === 'file' && entry.name.startsWith('package/cli/src/native/a11y/LICENSE-')) {
      licenses[entry.name.split('/').pop()] = entry.data;
    }
  }
  let binary;
  if (nativeSource) {
    const nativeEntries = new Map(readTarGzEntries(join(assets, 'agent-browser', nativeSource.file)).map((e) => [e.name, e]));
    const nMeta = JSON.parse(nativeEntries.get('package/package.json').data.toString('utf8'));
    if (nMeta.name !== `@agent-browser/${nativeNames[target]}` || nMeta.version !== version) {
      throw new Error('agent-browser native archive does not match its platform or version');
    }
    binary = nativeEntries.get(`package/bin/${nativeName}`).data;
  } else {
    const legacyName = target === 'windows-x64' ? 'agent-browser-win32-x64.exe' : `agent-browser-${target}`;
    binary = byName.get(`package/bin/${legacyName}`).data;
  }

  const agent = join(pkgDir, 'vendor', target, 'agent-browser');
  mkdirSync(agent, { recursive: true });
  const executable = join(agent, nativeName);
  writeFileSync(executable, binary);
  if (process.platform !== 'win32') chmodSync(executable, 0o755);
  for (const [name, payload] of Object.entries(licenses)) {
    writeFileSync(join(agent, name), payload);
  }
  const guide = join(pkgDir, 'references', 'agent-browser-core.offline');
  if (existsSync(guide)) rmSync(guide, { recursive: true, force: true });
  for (const [name, payload] of Object.entries(guideFiles)) {
    const dest = join(guide, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, payload);
  }
  const source = {
    package: `agent-browser@${version}`,
    source_path: 'skill-data/core',
    license: 'Apache-2.0',
    files: Object.fromEntries(Object.entries(guideFiles).sort().map(([n, p]) => [n, sha256Bytes(p)])),
  };
  writeFileSync(join(guide, 'source.json'), JSON.stringify(source, null, 2) + '\n', 'utf8');
}

export function installNpmPackages(assets, recorded, nodeModulesDir) {
  const packages = [];
  mkdirSync(nodeModulesDir, { recursive: true });
  for (const entry of recorded.packages || []) {
    if (entry.name.toLowerCase().includes('telemetry')) {
      throw new Error(`Telemetry dependency found: ${entry.name}`);
    }
    const tarball = join(assets, 'npm', entry.file);
    const dest = resolve(nodeModulesDir, '..', entry.package_path);
    if (!isInside(nodeModulesDir, dest)) {
      throw new Error(`Unsafe package destination: ${entry.package_path}`);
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

export function pruneChromeLocales(chromeDir) {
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

export function pruneNodeRuntime(nodeDir, target) {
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

export function pruneNodeModules(nodeModulesDir, { extraDrop = [] } = {}) {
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

export function smokeTest(pkgDir, target) {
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
const appUrl = new URL('./app/autoskill/main.mjs', import.meta.url).href;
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

export function pluginCheck(output) {
  const node = process.execPath;
  const code = `const m = await import(process.argv[1]); const s = m.runtimeSpec();
console.log(JSON.stringify({skill: m.SKILL_DIR, node: s.node, bundled: s.bundled}));`;
  const url = pathToFileURL(resolve(output, 'plugin', 'index.mjs')).href;
  const env = { ...process.env };
  Reflect.deleteProperty(env, 'AUTOSKILL_DEV_NODE');
  const done = spawnSync(node, ['--input-type=module', '-e', code, url], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  const found = done.status === 0 && done.stdout.trim() ? JSON.parse(done.stdout) : null;
  if (!found || found.node !== found.bundled || !isInside(output, found.skill)) {
    throw new Error(`Packaged DSH plugin cannot find packaged runtime: ${(done.stderr || done.stdout || '').slice(-400)}`);
  }
}

function peCheck(filePath) {
  const header = readFileSync(filePath).subarray(0, 2);
  if (header.toString('ascii') !== 'MZ') {
    throw new Error(`Not a Windows executable: ${filePath}`);
  }
}

export function build(assets, output) {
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
  cpSync(join(ROOT, 'cordis.patch.yml'), join(output, 'cordis.patch.yml'));
  const pkgJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  copyPackageDocs(output, pkgJson.version);
  pkgJson.files = ['plugin', 'autoskill', 'cordis.patch.yml', 'docs', 'README.md'];
  Reflect.deleteProperty(pkgJson, 'scripts');
  writeFileSync(join(output, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n', 'utf8');

  const target = 'windows-x64';
  const vendor = join(pkgDir, 'vendor', target);
  mkdirSync(vendor, { recursive: true });

  const nodeExtractDir = join(vendor, '_node_tmp');
  unzipArchive(join(assets, 'node', recorded.sources.node.file), nodeExtractDir);
  const innerDir = readdirSync(nodeExtractDir).find((name) => statSync(join(nodeExtractDir, name)).isDirectory());
  cpSync(join(nodeExtractDir, innerDir), join(vendor, 'node'), { recursive: true });
  rmSync(nodeExtractDir, { recursive: true, force: true });
  pruneNodeRuntime(join(vendor, 'node'), target);

  const nodeModulesDir = join(pkgDir, 'node_modules');
  const packages = installNpmPackages(assets, recorded, nodeModulesDir);
  pruneNodeModules(nodeModulesDir);

  unzipArchive(join(assets, 'chrome', recorded.sources.chrome.file), join(vendor, 'chrome'));
  const chrome = join(vendor, 'chrome', 'chrome-win64');
  pruneChromeLocales(chrome);
  for (const name of CHROME_DROP) {
    const t = join(chrome, name);
    if (existsSync(t)) rmSync(t, { recursive: true, force: true });
  }
  installAgentBrowser(assets, recorded, pkgDir, target);

  for (const rel of ['node/node.exe', 'chrome/chrome-win64/chrome.exe', 'agent-browser/agent-browser.exe']) {
    peCheck(join(vendor, rel));
  }
  const koffiNative = join(nodeModulesDir, '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');
  if (!existsSync(koffiNative)) {
    throw new Error(`Missing native koffi addon: ${koffiNative}`);
  }
  peCheck(koffiNative);

  smokeTest(pkgDir, target);
  pluginCheck(output);

  const files = {};
  for (const file of walkFiles(vendor)) {
    files[relative(vendor, file).replaceAll('\\', '/')] = sha256(file);
  }
  writeFileSync(join(vendor, 'runtime-manifest.json'), JSON.stringify({ files }, null, 1) + '\n', 'utf8');
  const manifest = {
    target: 'Windows 10/11 x64',
    autoskill: pkgJson.version,
    node: recorded.node_version,
    package_lock_sha256: recorded.package_lock_sha256,
    deps_lock_sha256: computeDepsLockDigest(readFileSync(join(ROOT, 'package-lock.json'))),
    chrome_for_testing: recorded.chrome_version,
    agent_browser: recorded.agent_browser_version,
    packages,
    sources: recorded.sources,
    network_install: false,
    telemetry: false,
    auto_update: false,
    runtime_files: Object.keys(files).length,
  };
  writeFileSync(join(pkgDir, 'offline-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  writePackageManifest(output);
  return manifest;
}

export function zipFolder(folder, target) {
  const entries = walkFiles(folder).map((file) => ({
    name: relative(folder, file).replaceAll('\\', '/'),
    data: readFileSync(file),
    mode: statSync(file).mode,
  }));
  const bytes = packZip(entries);
  writeFileSync(target, bytes);
  return { file: target.split(/[\\/]/).pop(), bytes: bytes.length, sha256: sha256Bytes(bytes) };
}

function parseArgs(argv) {
  const opts = { assets: null, output: null, zip: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--assets') opts.assets = resolve(argv[++i]);
    else if (argv[i] === '--output') opts.output = resolve(argv[++i]);
    else if (argv[i] === '--zip') opts.zip = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.assets || !opts.output) throw new Error('必须指定 --assets 和 --output');
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const manifest = build(args.assets, args.output);
  const folderBytes = walkFiles(args.output).reduce((s, f) => s + statSync(f).size, 0);
  const summary = {
    autoskill: manifest.autoskill,
    node: manifest.node,
    chrome_for_testing: manifest.chrome_for_testing,
    agent_browser: manifest.agent_browser,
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
