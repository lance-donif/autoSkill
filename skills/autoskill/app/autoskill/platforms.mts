// Native platform diagnostics and offline browser configuration.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as browserConfig from './browser-config.mts';
import * as store from './core/store.mts';
import { isFile, isInside, readJsonStrict } from './files.mts';
import { withNamedLock } from './locking.mts';
import * as maintenance from './maintenance.mts';
import * as paths from './paths.mts';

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

export interface SystemInfo {
  system: NodeJS.Platform;
  machine: NodeJS.Architecture;
  target: string;
  distribution: string;
  distribution_id: string;
  libc: string;
  libc_version: string;
  uos: boolean;
  uos_hardware_verified: boolean;
}

export interface BinaryStatus {
  ok: boolean;
  path?: string;
  version?: string;
  major?: number;
  error?: string;
}

function readOsRelease(): Record<string, string> {
  if (process.platform !== 'linux') return {};
  for (const candidate of ['/etc/os-release', '/usr/lib/os-release']) {
    if (!existsSync(candidate)) continue;
    try {
      const out: Record<string, string> = {};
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

function detectLibc(): { libc: string; libcVersion: string } {
  if (process.platform !== 'linux') return { libc: '', libcVersion: '' };
  try {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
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
    if (match) return { libc: 'glibc', libcVersion: match[1] ?? '' };
  } catch {
    // Ignore missing ldd.
  }
  return { libc: '', libcVersion: '' };
}

function findOnPath(names: string[]): string | null {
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

export function systemInfo(): SystemInfo {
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

export function runtimeProblems(info: SystemInfo | null = null): string[] {
  const current = info || systemInfo();
  const problems: string[] = [];
  if (!['windows-x64', 'linux-x64', 'linux-arm64'].includes(current.target)) {
    problems.push('没有这个系统 / CPU 的运行时：' + current.target);
  }
  const majorNode = Number.parseInt(String(process.versions.node).split('.')[0] ?? '', 10);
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

export function checkPackages(names: readonly string[] = REQUIRED_PACKAGES): Record<string, boolean> {
  const result: Record<string, boolean> = {};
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

export function binaryStatus(binary: string | null | undefined): BinaryStatus {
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
    const result: BinaryStatus = { ok: done.status === 0, path: binary, version: output.slice(0, 500) };
    const match = output.match(/(?:Chrome(?: for Testing|Driver)?|Chromium)\s+(\d+)\./i);
    if (match?.[1]) result.major = Number.parseInt(match[1], 10);
    if (!result.ok) {
      result.error = output.slice(0, 500) || `退出码 ${done.status}`;
    }
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, path: binary, error: msg.slice(0, 500) };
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
    recorder: 'playwright',
  };
}

export function configure(chrome: string | null = null): Record<string, unknown> {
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
  const attempted: BinaryStatus[] = [];
  const unique = [...new Set(candidates.filter((c): c is string => Boolean(c)))];
  for (let index = 0; index < unique.length; index += 1) {
    const check = binaryStatus(unique[index]);
    attempted.push(check);
    if (!check.ok || !check.path) continue;
    const absPath = resolve(check.path);
    const vendorAbs = resolve(paths.VENDOR);
    const value = isInside(vendorAbs, absPath) ? relative(vendorAbs, absPath).replaceAll('\\', '/') : absPath;
    const file = paths.runtimeSettingsFile();
    const existing = isFile(file) ? (() => {
      try {
        return readJsonStrict(file) as Record<string, unknown>;
      } catch {
        return {} as Record<string, unknown>;
      }
    })() : {} as Record<string, unknown>;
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


if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let chromiumPath: string | null = null;
  let launch = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--chromium' && i + 1 < argv.length) {
      chromiumPath = argv[++i] ?? null;
    } else if (arg.startsWith('--chromium=')) {
      chromiumPath = arg.slice('--chromium='.length);
    } else if (arg === '--launch') {
      launch = true;
    }
  }
  const result = configure(chromiumPath);
  if (launch && result.ok) {
    const cli = await import('./cli.mts');
    const doctorResult = await cli.doctor(true) as { ok?: boolean } | null | undefined;
    result.doctor = doctorResult;
    result.ok = Boolean(doctorResult?.ok);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.ok ? 0 : 2);
}
