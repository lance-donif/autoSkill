// Resolve program resources and user data independently, including DSH's data-root binding.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath } from './files.mjs';
import { caseSkill, deliveryDir, errorDir, syncDir } from './workspace-settings.mjs';

const workspaceScope = new AsyncLocalStorage();
export const SKILL = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '');
export const APP = join(SKILL, 'app');

export function runtimeTarget(system = process.platform, machine = process.arch) {
  const architecture = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64' }[machine.toLowerCase()] ?? machine.toLowerCase();
  return `${system === 'win32' ? 'windows' : system}-${architecture}`;
}

export const VENDOR = join(SKILL, 'vendor', runtimeTarget());
export const OFFLINE_ENV = Object.freeze({
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  DO_NOT_TRACK: '1',
  OTEL_SDK_DISABLED: 'true',
  SE_AVOID_STATS: 'true',
  SE_OFFLINE: 'true',
});

export function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (sep === '\\' && value.startsWith('~\\'))) return join(homedir(), value.slice(2));
  return value;
}

export function defaultWorkspace(env = process.env) {
  const home = process.platform === 'win32' ? env.USERPROFILE || homedir() : homedir();
  return canonicalPath(join(home, 'autoSkill-data'));
}

export function workspace() {
  const scoped = workspaceScope.getStore();
  if (scoped !== undefined) return scoped;
  const configured = process.env.AUTOSKILL_WORKSPACE;
  return configured ? canonicalPath(expandHome(configured)) : defaultWorkspace();
}

export function withWorkspace(root, callback) {
  return workspaceScope.run(canonicalPath(expandHome(root)), callback);
}

export function workspaceSnapshot(callback) {
  return workspaceScope.run(workspace(), callback);
}

export function localPath(root = workspace()) {
  return join(root, '.local');
}

export function serviceFile(root = workspace()) {
  return join(localPath(root), 'service.json');
}

export function browserControl(root = workspace()) {
  return join(localPath(root), 'browser-control');
}

export function runtimeSettingsFile(root = workspace()) {
  return join(localPath(root), 'runtime-settings', `${runtimeTarget()}.json`);
}

export function childEnv(extra = {}) {
  return { ...process.env, ...OFFLINE_ENV, AUTOSKILL_WORKSPACE: resolve(workspace()), ...extra };
}

export function projectsDir(root = workspace()) {
  const folder = join(root, 'projects');
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function platformAccountsFile(root = workspace()) {
  return join(localPath(root), 'platform-accounts.json');
}

function canWrite(folder) {
  const probe = join(folder, `.write-test-${process.pid}`);
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(probe, 'x', 'ascii');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

export function writable(root = workspace()) {
  return canWrite(localPath(root));
}

export function restricted(root = workspace()) {
  if (!writable(root)) return `数据目录不可写：${root}`;
  const control = browserControl(root);
  if (!canWrite(control)) return `浏览器控制目录不可写：${control}`;
  return '';
}

function httpBypassEntry(entry) {
  if (!entry.startsWith('[') || !entry.includes(']')) return entry;
  const close = entry.indexOf(']');
  const address = entry.slice(1, close);
  const suffix = entry.slice(close + 1);
  if (isIP(address) !== 6) return entry;
  if (!suffix) return address;
  if (suffix.startsWith(':') && /^\d+$/.test(suffix.slice(1))) {
    return `[${address}]${suffix}`;
  }
  return entry;
}

export function configureHttpEnvironment() {
  const current = process.env.no_proxy ?? process.env.NO_PROXY ?? '';
  const entries = current.split(',').map((part) => part.trim()).filter(Boolean);
  const normalized = entries.map(httpBypassEntry);
  const bypass = [...new Set([...normalized, 'localhost', '127.0.0.1', '::1'])].join(',');
  process.env.NO_PROXY = bypass;
  process.env.no_proxy = bypass;
}

export { caseSkill, syncDir, errorDir, deliveryDir };
export const case_skill = (root = workspace()) => caseSkill(root);
export const sync_dir = (root = workspace()) => syncDir(root);
export const error_dir = (root = workspace()) => errorDir(root);
export const delivery_dir = (root = workspace()) => deliveryDir(root);
