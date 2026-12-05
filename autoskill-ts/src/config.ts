import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1920, height: 1080 });

export interface EnvConfig {
  name: string;
  uiBaseUrl: string;
  apiBaseUrl: string;
  insecureTls?: boolean;
  loginRequired: boolean;
  timeoutMs: number;
  vars: Record<string, string | number | boolean>;
}

export interface ProjectConfig {
  project: string;
  rootDir: string;
  defaultEnv: string;
  environments: Record<string, EnvConfig>;
  secrets: Record<string, string>;
}

export interface LocalSettings {
  browser: 'bundled' | 'system';
  headed: boolean;
}

export interface ResolvedBrowserSettings {
  browserMode: 'bundled' | 'system';
  headed: boolean;
  executablePath: string | null;
  viewport: { width: number; height: number };
}

function isPrivateHost(host: string): boolean {
  const h = host.replace(/\.$/, '').toLowerCase();
  if (!h) return false;
  if (!h.includes('.') || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return true;
    const parts = h.split('.').map(Number);
    return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
  }
  if (ipVer === 6) {
    return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:');
  }
  return false;
}

export function resolveIgnoreHttpsErrors(env: EnvConfig, overrideUrl?: string): boolean {
  if (typeof env.insecureTls === 'boolean') return env.insecureTls;
  const target = overrideUrl || env.uiBaseUrl || env.apiBaseUrl;
  try {
    const u = new URL(target);
    if (u.protocol !== 'https:') return false;
    return isPrivateHost(u.hostname);
  } catch {
    return false;
  }
}

export function detectSystemBrowser(platform: NodeJS.Platform = process.platform): string | null {
  const candidates: string[] = [];
  if (platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/Microsoft Edge.app',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export function loadLocalSettings(workspaceDir: string): LocalSettings {
  const file = path.join(workspaceDir, '.autoskill', 'settings.json');
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        browser: parsed.browser === 'system' ? 'system' : 'bundled',
        headed: typeof parsed.headed === 'boolean' ? parsed.headed : true,
      };
    } catch {
      // fall through to defaults
    }
  }
  return { browser: 'bundled', headed: true };
}

export function saveLocalSettings(workspaceDir: string, patch: Partial<LocalSettings>): LocalSettings {
  const current = loadLocalSettings(workspaceDir);
  const next: LocalSettings = {
    browser: patch.browser === 'system' ? 'system' : (patch.browser === 'bundled' ? 'bundled' : current.browser),
    headed: typeof patch.headed === 'boolean' ? patch.headed : current.headed,
  };
  const dir = path.join(workspaceDir, '.autoskill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function resolveBrowserSettings(
  workspaceDir: string,
  overrides: { headed?: boolean; browser?: 'bundled' | 'system' } = {},
): ResolvedBrowserSettings {
  const saved = loadLocalSettings(workspaceDir);
  const browserMode = overrides.browser ?? (process.env.AUTOSKILL_BROWSER === 'system' ? 'system' : saved.browser);
  const envHeaded = process.env.AUTOSKILL_HEADED;
  const headed = typeof overrides.headed === 'boolean'
    ? overrides.headed
    : (envHeaded === '0' || envHeaded === '1' ? envHeaded === '1' : saved.headed);
  const explicit = process.env.AUTOSKILL_CHROMIUM && fs.existsSync(process.env.AUTOSKILL_CHROMIUM)
    ? process.env.AUTOSKILL_CHROMIUM
    : null;
  const executablePath = explicit ?? (browserMode === 'system' ? detectSystemBrowser() : null);
  return {
    browserMode,
    headed,
    executablePath,
    viewport: { ...DEFAULT_VIEWPORT },
  };
}

function loadDotEnv(filePath: string): Record<string, string> {
  const secrets: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return secrets;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (k) secrets[k] = v;
  }
  return secrets;
}

export function initProject(
  projectDir: string,
  projectName: string,
  uiUrl: string,
  apiUrl = '',
  insecureTls?: boolean,
): string {
  const root = path.resolve(projectDir);
  for (const sub of ['specs', 'cases/draft', 'cases/verified', 'bugs', 'deliverables', '.autoskill/evidence']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const cfgPath = path.join(root, 'autoskill.json');
  if (!fs.existsSync(cfgPath)) {
    const cleanUi = uiUrl.replace(/\/+$/, '');
    const cleanApi = (apiUrl || uiUrl).replace(/\/+$/, '');
    const payload = {
      project: projectName,
      defaultEnv: 'default',
      environments: {
        default: {
          uiBaseUrl: cleanUi,
          apiBaseUrl: cleanApi,
          ...(typeof insecureTls === 'boolean' ? { insecureTls } : {}),
          loginRequired: false,
          timeoutMs: 15000,
          vars: {},
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  return cfgPath;
}

export function loadProjectConfig(projectDir: string): ProjectConfig {
  const root = path.resolve(projectDir);
  const cfgPath = path.join(root, 'autoskill.json');
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`Missing autoskill.json in ${root}`);
  }
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const environments: Record<string, EnvConfig> = {};
  for (const [name, d] of Object.entries<any>(raw.environments || {})) {
    const uiBaseUrl = String(d?.uiBaseUrl || '').replace(/\/+$/, '');
    const apiBaseUrl = String(d?.apiBaseUrl || uiBaseUrl).replace(/\/+$/, '');
    environments[name] = {
      name,
      uiBaseUrl,
      apiBaseUrl,
      ...(typeof d?.insecureTls === 'boolean' ? { insecureTls: d.insecureTls } : {}),
      loginRequired: Boolean(d?.loginRequired ?? false),
      timeoutMs: Number(d?.timeoutMs ?? 15000),
      vars: { ...(d?.vars || {}) },
    };
  }
  const defaultEnv = raw.defaultEnv && environments[raw.defaultEnv]
    ? raw.defaultEnv
    : (Object.keys(environments)[0] || 'default');
  const secrets = loadDotEnv(path.join(root, '.env.local'));
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('AUTOSKILL_SECRET_') && v !== undefined) {
      secrets[k.slice('AUTOSKILL_SECRET_'.length)] = v;
    }
  }
  return {
    project: String(raw.project || path.basename(root)),
    rootDir: root,
    defaultEnv,
    environments,
    secrets,
  };
}
