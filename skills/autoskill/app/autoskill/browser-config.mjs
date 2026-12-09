import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { canonicalPath, isFile, readJson } from './files.mjs';
import { runtimeSettingsFile, runtimeTarget, VENDOR, workspace } from './paths.mjs';
import { settings } from './workspace-settings.mjs';

export const QUIET_CHROME_ARGS = Object.freeze([
  '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--disable-sync',
  '--disable-breakpad', '--disable-crash-reporter', '--no-pings', '--metrics-recording-only', '--no-default-browser-check',
  '--no-first-run', '--disable-features=OptimizationHints,MediaRouter,Translate',
]);

function executable(file) {
  try {
    if (!file || !isFile(file)) return null;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return file;
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') return null;
    throw error;
  }
}

function onPath(names) {
  const paths = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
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

export function bundledChromePath() {
  if (process.platform !== 'linux') return join(VENDOR, 'chrome', 'chrome-win64', 'chrome.exe');
  const folder = runtimeTarget() === 'linux-arm64' ? 'chrome-linux-arm64' : 'chrome-linux64';
  return join(VENDOR, 'chrome', folder, 'chrome');
}

function configuredBinary(key, variable, root, explicitlySelected) {
  if (process.env[variable]) return executable(process.env[variable]);
  const local = runtimeSettingsFile(root);
  const file = isFile(local) ? local : join(VENDOR, 'runtime-settings.json');
  const config = readJson(file);
  if (!config[key]) return null;
  const candidate = isAbsolute(config[key]) ? config[key] : join(VENDOR, config[key]);
  const detected = config.browser_selection === 'detected'
    || (config.browser_selection == null && canonicalPath(candidate) === canonicalPath(bundledChromePath()));
  return explicitlySelected && detected ? null : executable(candidate);
}

export function browserMode(root = workspace()) {
  const configured = process.env.AUTOSKILL_BROWSER || settings(root).browser;
  return configured === 'system' ? 'system' : 'bundled';
}

export function systemChrome() {
  if (process.platform === 'linux') return onPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
  if (process.platform === 'darwin') return executable('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const programRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const prefix of programRoots) {
    const chrome = executable(join(prefix, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    const edge = executable(join(prefix, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    if (chrome || edge) return chrome || edge;
  }
  return null;
}

export function chrome({ bundled = false, root = workspace() } = {}) {
  const explicit = configuredBinary('chrome', 'AUTOSKILL_CHROMIUM', root, true);
  if (explicit) return explicit;
  if (!bundled && browserMode(root) === 'system') {
    const system = systemChrome();
    if (system) return system;
  }
  const provisioned = process.platform === 'linux' && configuredBinary('chrome', 'AUTOSKILL_CHROMIUM', root, false);
  const bundledFound = provisioned || executable(bundledChromePath());
  if (bundledFound || bundled) return bundledFound;
  return systemChrome();
}

export function browserInfo(root = workspace()) {
  return { mode: browserMode(root), system: systemChrome(), bundled: chrome({ bundled: true, root }), using: chrome({ root }) };
}

export function missingChromeMessage() {
  return `找不到随包浏览器：${bundledChromePath()}。请从完整离线包解压浏览器，运行 autoskill doctor --launch 检查。`;
}

export function chromedriver(root = workspace()) {
  return configuredBinary('chromedriver', 'AUTOSKILL_CHROMEDRIVER', root, true);
}

function nativeRecorder(file) {
  if (!executable(file)) return null;
  const header = Buffer.alloc(4);
  try {
    const descriptor = openSync(file, 'r');
    try {
      readSync(descriptor, header, 0, header.length, 0);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return null;
  }
  const magic = header.toString('hex');
  return magic.startsWith('4d5a') || ['7f454c46', 'cffaedfe', 'feedfacf', 'cafebabe'].includes(magic) ? file : null;
}

function npmRecorder(shim) {
  const resolved = canonicalPath(shim);
  const native = nativeRecorder(resolved);
  if (native) return native;
  const folder = dirname(resolved);
  const target = runtimeTarget();
  const name = target === 'windows-x64' ? 'agent-browser.exe' : 'agent-browser';
  const oldBinary = target === 'windows-x64' ? 'agent-browser-win32-x64.exe' : `agent-browser-${target}`;
  const packages = { 'linux-x64': 'linux-x64-gnu', 'linux-arm64': 'linux-arm64-gnu', 'windows-x64': 'win32-x64-msvc' };
  const binary = `cli-${packages[target] ?? target}`;
  for (const bin of [folder, join(folder, 'node_modules', 'agent-browser', 'bin'), join(dirname(folder), 'agent-browser', 'bin')]) {
    const legacy = executable(join(bin, oldBinary));
    if (legacy) return legacy;
    for (const modules of [join(dirname(bin), 'node_modules'), dirname(dirname(bin))]) {
      const found = nativeRecorder(join(modules, '@agent-browser', binary, 'bin', name));
      if (found) return found;
    }
  }
  return null;
}

export function agentBrowser() {
  const name = process.platform === 'linux' ? 'agent-browser' : 'agent-browser.exe';
  const prepared = executable(process.env.AUTOSKILL_AGENT_BROWSER) || executable(join(VENDOR, 'agent-browser', name));
  if (prepared) return prepared;
  const shim = onPath(['agent-browser']);
  return shim ? npmRecorder(shim) : null;
}

export function headed(root = workspace()) {
  const override = process.env.AUTOSKILL_HEADED;
  if (override === '0' || override === '1') return override === '1';
  const saved = settings(root).dashboard?.headed;
  return typeof saved === 'boolean' ? saved : true;
}

export function displayProblem(visible) {
  if (visible && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return '显示浏览器窗口需要图形桌面。请在有桌面会话的环境中启动 autoSkill 或 DSH。';
  }
  return null;
}
