// Resolve program resources and user data independently, including DSH's data-root binding.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dataRefs from './data-refs.mjs';
import { canonicalPath, isRecord, readJson } from './files.mjs';
import { sessionKey } from './task-context.mjs';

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
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AGENT_BROWSER_')));
  return { ...environment, ...OFFLINE_ENV, AUTOSKILL_WORKSPACE: resolve(workspace()), ...extra };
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

export function caseSkill(root = workspace()) {
  const original = process.env.AUTOSKILL_CASE_SKILL;
  if (!original) return join(localPath(root), 'case-plans', sessionKey(), 'autoskill-cases');
  const selected = canonicalPath(expandHome(original));
  for (const candidate of dataRefs.isAbsolute(original) ? [original, selected] : [selected]) {
    try {
      return dataRefs.resolve(candidate, root);
    } catch (error) {
      if (!(error instanceof dataRefs.UnmappedPathError)) throw error;
    }
  }
  return selected;
}

function readSettingsSafe(root = workspace()) {
  try {
    const value = readJson(join(localPath(root), 'settings.json'));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function configuredFolder(key, variable, root = workspace()) {
  const value = process.env[variable] || readSettingsSafe(root)[key];
  return typeof value === 'string' && value.trim() ? canonicalPath(expandHome(value)) : null;
}

export function syncDir(root = workspace()) {
  return configuredFolder('sync_dir', 'AUTOSKILL_SYNC_DIR', root);
}

export function errorDir(root = workspace()) {
  return configuredFolder('error_dir', 'AUTOSKILL_ERROR_DIR', root);
}

export function deliveryDir(root = workspace()) {
  const selected = configuredFolder('delivery_dir', 'AUTOSKILL_DELIVERY_DIR', root);
  if (selected) return selected;
  if ((process.env.AUTOSKILL_HOST || 'generic') === 'generic') return null;
  const caller = process.env.AUTOSKILL_CALLER_CWD;
  if (!caller) return null;
  const folder = canonicalPath(expandHome(caller));
  return folder === canonicalPath(SKILL) || folder === canonicalPath(root) ? null : folder;
}

export const case_skill = caseSkill;
export const sync_dir = syncDir;
export const error_dir = errorDir;
export const delivery_dir = deliveryDir;
