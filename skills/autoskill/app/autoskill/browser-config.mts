import { accessSync, constants, readdirSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { canonicalPath, isFile, isRecord, readJson, readJsonStrict } from './files.mts';
import { runtimeSettingsFile, runtimeTarget, VENDOR, workspace } from './paths.mts';
import { settings } from './workspace-settings.mts';

export const LOOPBACK_IPV4_ALIAS = 'loopback.autoskill.local';
export const LOOPBACK_LOCALHOST_ALIAS = 'localhost.autoskill.local';

let cachedPolicyBlocksLoopback: boolean | null = null;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function isManagedLoopbackBlocked(): boolean {
  if (cachedPolicyBlocksLoopback !== null) return cachedPolicyBlocksLoopback;
  if (process.platform !== 'linux') {
    cachedPolicyBlocksLoopback = false;
    return false;
  }
  const policyDirs = ['/etc/chromium/policies/managed', '/etc/opt/chrome/policies/managed'];
  for (const dir of policyDirs) {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const parsed = readJsonStrict(join(dir, entry));
        const blocklist = isRecord(parsed) && Array.isArray(parsed.URLBlocklist) ? parsed.URLBlocklist : [];
        if (blocklist.includes('127.0.0.1') || blocklist.includes('localhost')) {
          cachedPolicyBlocksLoopback = true;
          return true;
        }
      } catch {
        // Ignore unreadable policy file.
      }
    }
  }
  cachedPolicyBlocksLoopback = false;
  return false;
}

export const QUIET_CHROME_ARGS = Object.freeze([
  '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--disable-sync',
  '--disable-breakpad', '--disable-crash-reporter', '--no-pings', '--metrics-recording-only', '--no-default-browser-check',
  '--no-first-run', '--disable-dev-shm-usage', '--disable-gpu', '--disable-features=OptimizationHints,MediaRouter,Translate',
  ...(isManagedLoopbackBlocked()
    ? [`--host-resolver-rules=MAP ${LOOPBACK_IPV4_ALIAS} 127.0.0.1,MAP ${LOOPBACK_LOCALHOST_ALIAS} 127.0.0.1`]
    : []),
]);

function serializeMappedUrl(parsed: URL, rawUrl: string): string {
  const out = parsed.toString();
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash && !rawUrl.endsWith('/')) {
    return out.slice(0, -1);
  }
  return out;
}

export function toBrowserLoopbackUrl(rawUrl: string): string;
export function toBrowserLoopbackUrl<T>(rawUrl: T): T;
export function toBrowserLoopbackUrl(rawUrl: unknown): unknown {
  if (process.env.AUTOSKILL_DISABLE_LOOPBACK_ALIAS === '1') return rawUrl;
  if (!isManagedLoopbackBlocked() || typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === '127.0.0.1') {
      parsed.hostname = LOOPBACK_IPV4_ALIAS;
      return serializeMappedUrl(parsed, rawUrl);
    }
    if (parsed.hostname === 'localhost') {
      parsed.hostname = LOOPBACK_LOCALHOST_ALIAS;
      return serializeMappedUrl(parsed, rawUrl);
    }
  } catch {
    return rawUrl;
  }
  return rawUrl;
}

export function fromBrowserLoopbackUrl(rawUrl: string): string;
export function fromBrowserLoopbackUrl<T>(rawUrl: T): T;
export function fromBrowserLoopbackUrl(rawUrl: unknown): unknown {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  if (!rawUrl.includes(LOOPBACK_IPV4_ALIAS) && !rawUrl.includes(LOOPBACK_LOCALHOST_ALIAS)) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === LOOPBACK_IPV4_ALIAS) {
      parsed.hostname = '127.0.0.1';
      return serializeMappedUrl(parsed, rawUrl);
    }
    if (parsed.hostname === LOOPBACK_LOCALHOST_ALIAS) {
      parsed.hostname = 'localhost';
      return serializeMappedUrl(parsed, rawUrl);
    }
  } catch {
    return restoreLoopbackAliasText(rawUrl);
  }
  return restoreLoopbackAliasText(rawUrl);
}

export function restoreLoopbackAliasText(text: string): string;
export function restoreLoopbackAliasText<T>(text: T): T;
export function restoreLoopbackAliasText(text: unknown): unknown {
  if (typeof text !== 'string' || !text) return text;
  if (!text.includes(LOOPBACK_IPV4_ALIAS) && !text.includes(LOOPBACK_LOCALHOST_ALIAS)) return text;
  return text
    .replaceAll(LOOPBACK_IPV4_ALIAS, '127.0.0.1')
    .replaceAll(LOOPBACK_LOCALHOST_ALIAS, 'localhost');
}

function mapCookieDomain(domain: unknown, toBrowser: boolean): unknown {
  if (typeof domain !== 'string' || !domain) return domain;
  const dot = domain.startsWith('.') ? '.' : '';
  const bare = dot ? domain.slice(1) : domain;
  if (toBrowser) {
    if (bare === '127.0.0.1') return `${dot}${LOOPBACK_IPV4_ALIAS}`;
    if (bare === 'localhost') return `${dot}${LOOPBACK_LOCALHOST_ALIAS}`;
    return domain;
  }
  if (bare === LOOPBACK_IPV4_ALIAS) return `${dot}127.0.0.1`;
  if (bare === LOOPBACK_LOCALHOST_ALIAS) return `${dot}localhost`;
  return domain;
}

function mapOriginString(origin: string, toBrowser: boolean): string {
  if (!origin) return origin;
  const mapped = toBrowser ? toBrowserLoopbackUrl(origin) : fromBrowserLoopbackUrl(origin);
  try {
    return new URL(mapped).origin;
  } catch {
    return mapped;
  }
}

function remapStorageState(state: unknown, toBrowser: boolean): unknown {
  if (!state || typeof state !== 'object') return state;
  const out = structuredClone(state) as Record<string, unknown>;
  if (Array.isArray(out.cookies)) {
    out.cookies = out.cookies.map((c: unknown) => (isRecord(c) ? { ...c, domain: mapCookieDomain(c.domain, toBrowser) } : c));
  }
  if (Array.isArray(out.origins)) {
    out.origins = out.origins.map((o: unknown) => (isRecord(o) ? { ...o, origin: typeof o.origin === 'string' ? mapOriginString(o.origin, toBrowser) : o.origin } : o));
  }
  if (isRecord(out._session_storage)) {
    out._session_storage = Object.fromEntries(
      Object.entries(out._session_storage).map(([k, v]) => [mapOriginString(k, toBrowser), v]),
    );
  }
  return out;
}

export function toBrowserStorageState<T>(state: T): T {
  if (!isManagedLoopbackBlocked() || !state || typeof state !== 'object') return state;
  return remapStorageState(state, true) as T;
}

export function fromBrowserStorageState<T>(state: T): T {
  if (!state || typeof state !== 'object') return state;
  return remapStorageState(state, false) as T;
}

function executable(file: string | null | undefined): string | null {
  try {
    if (!file || !isFile(file)) return null;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return file;
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'EACCES' || code === 'EPERM') return null;
    throw error;
  }
}

function onPath(names: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const paths = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const name of names) {
    for (const folder of paths) {
      for (const suffix of extensions) {
        const found = executable(join(folder, name + suffix));
        if (found) return found;
      }
    }
  }
  return null;
}

export function bundledChromePath(): string {
  if (process.platform !== 'linux') return join(VENDOR, 'chrome', 'chrome-win64', 'chrome.exe');
  const folder = runtimeTarget() === 'linux-arm64' ? 'chrome-linux-arm64' : 'chrome-linux64';
  return join(VENDOR, 'chrome', folder, 'chrome');
}

function configuredBinary(key: string, variable: string, root: string, explicitlySelected: boolean): string | null {
  if (process.env[variable]) return executable(process.env[variable]);
  const local = runtimeSettingsFile(root);
  const file = isFile(local) ? local : join(VENDOR, 'runtime-settings.json');
  const config = readJson(file);
  if (!isRecord(config) || typeof config[key] !== 'string' || !config[key]) return null;
  const rawBin = config[key];
  const candidate = isAbsolute(rawBin) ? rawBin : join(VENDOR, rawBin);
  const detected = config.browser_selection === 'detected'
    || (config.browser_selection == null && canonicalPath(candidate) === canonicalPath(bundledChromePath()));
  return explicitlySelected && detected ? null : executable(candidate);
}

export function browserMode(root: string = workspace()): 'system' | 'bundled' {
  const configured = process.env.AUTOSKILL_BROWSER || settings(root).browser;
  return configured === 'system' ? 'system' : 'bundled';
}

function isBrowserDisabledForFastTests(): boolean {
  const raw = String(process.env.AUTOSKILL_CHROMIUM ?? '').trim().toLowerCase();
  return process.env.AUTOSKILL_FAST_TESTS === '1' || raw === 'off' || raw === 'none';
}

export function systemChrome(): string | null {
  if (isBrowserDisabledForFastTests()) return null;
  if (process.platform === 'linux') return onPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
  if (process.platform === 'darwin') return executable('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const programRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter((p): p is string => Boolean(p));
  for (const prefix of programRoots) {
    const chromeBin = executable(join(prefix, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    const edgeBin = executable(join(prefix, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    if (chromeBin || edgeBin) return chromeBin || edgeBin;
  }
  return null;
}

export function chrome({ bundled = false, root = workspace() }: { bundled?: boolean; root?: string } = {}): string | null {
  if (isBrowserDisabledForFastTests()) return null;
  const explicit = configuredBinary('chrome', 'AUTOSKILL_CHROMIUM', root, true);
  if (explicit) return explicit;
  if (!bundled && browserMode(root) === 'system') {
    const system = systemChrome();
    if (system) return system;
  }
  const provisioned = process.platform === 'linux' ? configuredBinary('chrome', 'AUTOSKILL_CHROMIUM', root, false) : null;
  const bundledFound = provisioned || executable(bundledChromePath());
  if (bundledFound || bundled) return bundledFound;
  return systemChrome();
}

export function browserInfo(root: string = workspace()): { mode: 'system' | 'bundled'; system: string | null; bundled: string | null; using: string | null } {
  return { mode: browserMode(root), system: systemChrome(), bundled: chrome({ bundled: true, root }), using: chrome({ root }) };
}

export function missingChromeMessage(): string {
  return `找不到随包浏览器：${bundledChromePath()}。请从完整离线包解压浏览器，运行 autoskill doctor --launch 检查。`;
}

export function headed(root: string = workspace()): boolean {
  const override = process.env.AUTOSKILL_HEADED;
  if (override === '0' || override === '1') return override === '1';
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return false;
  }
  const dashboard = settings(root).dashboard;
  const saved = isRecord(dashboard) ? dashboard.headed : undefined;
  return typeof saved === 'boolean' ? saved : true;
}

export function displayProblem(visible: boolean): string | null {
  if (visible && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return '显示浏览器窗口需要图形桌面。请在有桌面会话的环境中启动 autoSkill 或 DSH。';
  }
  return null;
}

export function loopbackBlockedHint(status: unknown, bodyText = ''): string {
  if (!isManagedLoopbackBlocked() || Number(status) !== 403) return '';
  const text = String(bodyText || '');
  if (!/Blocked request|allowedHosts/i.test(text)) return '';
  return `检测到目标服务拒绝了回环别名 Host（HTTP 403）。请在开发服务器 allowedHosts 中放行 ${LOOPBACK_IPV4_ALIAS} / ${LOOPBACK_LOCALHOST_ALIAS}，或在无策略拦截环境中设置 AUTOSKILL_DISABLE_LOOPBACK_ALIAS=1。`;
}
