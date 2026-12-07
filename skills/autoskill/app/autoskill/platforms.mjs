// Native platform diagnostics and offline browser configuration.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as browserConfig from './browser-config.mjs';
import * as store from './core/store.mjs';
import { isFile, isInside } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import * as maintenance from './maintenance.mjs';
import * as paths from './paths.mjs';

const require = createRequire(import.meta.url);

export const REQUIRED_PACKAGES = Object.freeze([
  'ajv',
  'argparse',
  'jpeg-js',
  'koffi',
  'onnxruntime-web',
  'playwright-core',
  'pngjs',
  'tough-cookie',
  'undici',
]);

function readOsRelease() {
  if (process.platform !== 'linux') return {};
  for (const candidate of ['/etc/os-release', '/usr/lib/os-release']) {
    if (!existsSync(candidate)) continue;
    try {
      const out = {};
      for (const line of readFileSync(candidate, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        out[key] = val;
      }
      return out;
    } catch {
      // Try next release file.
    }
  }
  return {};
}

function detectLibc() {
  if (process.platform !== 'linux') return { libc: '', libcVersion: '' };
  try {
    const report = process.report?.getReport?.();
    const glibc = report?.header?.glibcVersionRuntime;
    if (typeof glibc === 'string' && glibc) {
      return { libc: 'glibc', libcVersion: glibc };
    }
  } catch {
    // Fall back to ldd probe.
  }
  try {
    const done = spawnSync('ldd', ['--version'], { encoding: 'utf8', timeout: 5000 });
    const out = `${done.stdout || ''}\n${done.stderr || ''}`;
    if (/musl/i.test(out)) return { libc: 'musl', libcVersion: '' };
    const match = out.match(/(\d+\.\d+(?:\.\d+)?)/);
    if (match) return { libc: 'glibc', libcVersion: match[1] };
  } catch {
    // Ignore missing ldd.
  }
  return { libc: '', libcVersion: '' };
}

function findOnPath(names) {
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = join(dir, name + ext);
        if (isFile(full)) return full;
      }
    }
  }
  return null;
}

export function systemInfo() {
  const release = readOsRelease();
  const { libc, libcVersion } = detectLibc();
  const distId = String(release.ID || '');
  const distName = String(release.NAME || '');
  const fallbackDist = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform;
  return {
    system: process.platform,
    machine: process.arch,
    target: paths.runtimeTarget(),
    distribution: release.PRETTY_NAME || fallbackDist,
    distribution_id: distId,
    libc,
    libc_version: libcVersion,
    uos: distId.toLowerCase() === 'uos' || distId.toLowerCase() === 'deepin' || distName.toLowerCase().includes('uos'),
    uos_hardware_verified: false,
  };
}

export function runtimeProblems(info = null) {
  const current = info || systemInfo();
  const problems = [];
  if (!['windows-x64', 'linux-x64', 'linux-arm64'].includes(current.target)) {
    problems.push('没有这个系统 / CPU 的运行时：' + current.target);
  }
  const majorNode = Number.parseInt(String(process.versions.node).split('.')[0], 10);
  if (!Number.isInteger(majorNode) || majorNode < 24) {
    problems.push(`需要 Node.js >= 24（当前 ${process.versions.node}）`);
  }
  if (current.system === 'linux') {
    const parts = String(current.libc_version || '').match(/\d+/g)?.slice(0, 2).map((n) => Number.parseInt(n, 10)) ?? [];
    const minor = parts[1] ?? 0;
    const major = parts[0] ?? 0;
    if (current.libc !== 'glibc' || major < 2 || (major === 2 && minor < 28)) {
      problems.push('Linux / UOS 需要 glibc >= 2.28；不支持 musl，不能替换或升级系统 glibc 来硬装');
    }
  }
  return problems;
}

export function checkPackages(names = REQUIRED_PACKAGES) {
  const result = {};
  for (const name of names) {
    try {
      require.resolve(name);
      result[name] = true;
    } catch {
      result[name] = false;
    }
  }
  return result;
}

export function binaryStatus(binary) {
  if (!binary) return { ok: false, error: '没有找到可执行文件' };
  try {
    const done = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 12_000,
      env: paths.childEnv(),
      windowsHide: true,
    });
    if (done.error) {
      return { ok: false, path: binary, error: String(done.error.message || done.error).slice(0, 500) };
    }
    const output = `${done.stdout || ''}${done.stderr || ''}`.trim();
    const result = { ok: done.status === 0, path: binary, version: output.slice(0, 500) };
    const match = output.match(/(?:Chrome(?: for Testing|Driver)?|Chromium)\s+(\d+)\./i);
    if (match) result.major = Number.parseInt(match[1], 10);
    if (!result.ok) {
      result.error = output.slice(0, 500) || `退出码 ${done.status}`;
    }
    return result;
  } catch (error) {
    return { ok: false, path: binary, error: String(error?.message || error).slice(0, 500) };
  }
}

export function bundleIntegrity() {
  const target = paths.runtimeTarget();
  const bundledNode = join(paths.VENDOR, 'node', ...(process.platform === 'win32' ? ['node.exe'] : ['bin', 'node']));
  const lockCandidates = [join(paths.SKILL, 'package-lock.json'), join(paths.SKILL, '..', '..', 'package-lock.json')];
  const lockFile = lockCandidates.find((file) => isFile(file)) || null;
  const packages = checkPackages();
  const missingPackages = Object.entries(packages).filter(([, ok]) => !ok).map(([name]) => name);
  return {
    target,
    node_version: process.versions.node,
    bundled_node: isFile(bundledNode) ? bundledNode : null,
    package_lock: lockFile,
    packages,
    missing_packages: missingPackages,
    chrome: browserConfig.chrome(),
    agent_browser: browserConfig.agentBrowser(),
  };
}

export function configure(chrome = null) {
  const info = systemInfo();
  const problems = runtimeProblems(info);
  if (problems.length) {
    return { ok: false, platform: info, problems };
  }
  const explicitChrome = chrome || process.env.AUTOSKILL_CHROMIUM || null;
  const candidates = [explicitChrome || browserConfig.chrome({ bundled: true })];
  if (!explicitChrome) {
    for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
      const found = findOnPath([name]);
      if (found) candidates.push(found);
    }
  }
  const attempted = [];
  const unique = [...new Set(candidates.filter(Boolean))];
  for (let index = 0; index < unique.length; index += 1) {
    const check = binaryStatus(unique[index]);
    attempted.push(check);
    if (!check.ok) continue;
    const absPath = resolve(check.path);
    const vendorAbs = resolve(paths.VENDOR);
    const value = isInside(vendorAbs, absPath) ? relative(vendorAbs, absPath).replaceAll('\\', '/') : absPath;
    const file = paths.runtimeSettingsFile();
    const existing = isFile(file) ? (() => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return {};
      }
    })() : {};
    const hadExplicit = Boolean(existing.chrome && existing.browser_selection !== 'detected');
    const settings = {
      chrome: isAbsolute(value) ? value : value,
      browser_selection: index === 0 && (explicitChrome || hadExplicit) ? 'explicit' : 'detected',
    };
    maintenance.access(paths.workspace(), () => {
      withNamedLock('runtime-settings', paths.runtimeTarget(), () => {
        store.write(file, settings);
      });
    });
    return {
      ok: true,
      platform: info,
      browser: check,
      settings: file,
      next: 'autoskill/autoskill doctor --launch，然后在 DSH 安装解压根目录',
    };
  }
  return {
    ok: false,
    platform: info,
    attempts: attempted,
    hint: 'UOS 可运行 sh setup-linux.sh --chromium /绝对路径/chromium。具体缺失库见 attempts。',
  };
}

export const system_info = systemInfo;
export const runtime_problems = runtimeProblems;
export const binary_status = binaryStatus;
export const check_packages = checkPackages;
export const bundle_integrity = bundleIntegrity;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let chromiumPath = null;
  let launch = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--chromium' && i + 1 < argv.length) {
      chromiumPath = argv[++i];
    } else if (argv[i].startsWith('--chromium=')) {
      chromiumPath = argv[i].slice('--chromium='.length);
    } else if (argv[i] === '--launch') {
      launch = true;
    }
  }
  const result = configure(chromiumPath);
  if (launch && result.ok) {
    const cli = await import('./cli.mjs');
    result.doctor = await cli.doctor(true);
    result.ok = Boolean(result.doctor?.ok);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.ok ? 0 : 2);
}
