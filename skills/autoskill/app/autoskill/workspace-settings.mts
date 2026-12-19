import { join } from 'node:path';
import { canonicalPath, isRecord, readJson, writeJson } from './files.mts';
import { withNamedLock } from './locking.mts';
import { expandHome, localPath, SKILL, workspace } from './workspace-paths.mts';
import { isAbsolute, resolve as resolveReference, UnmappedPathError } from './data-refs.mts';
import { sessionKey } from './task-context.mts';

function settingsFile(root: string): string {
  return join(localPath(root), 'settings.json');
}

export function settings(root = workspace()): Record<string, unknown> {
  try {
    const value = readJson(settingsFile(root));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function merge(previous: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  const entered: Array<[string, unknown]> = Object.entries(changes).map(([key, value]) => [key,
    Object.hasOwn(previous, key) && isRecord(previous[key]) && isRecord(value) ? merge(previous[key], value) : value]);
  return { ...previous, ...Object.fromEntries(entered) };
}

export function saveSettings(values: Record<string, unknown>, root = workspace()): Record<string, unknown> {
  return withNamedLock('settings', 'workspace', () => {
    const data = merge(settings(root), values);
    writeJson(settingsFile(root), data);
    return data;
  }, root);
}

function selectedFolder(key: string, variable: string, root: string): string | null {
  const value = process.env[variable] || settings(root)[key];
  return typeof value === 'string' && value.trim() ? canonicalPath(expandHome(value)) : null;
}

export function syncDir(root = workspace()) {
  return selectedFolder('sync_dir', 'AUTOSKILL_SYNC_DIR', root);
}

export function errorDir(root = workspace()) {
  return selectedFolder('error_dir', 'AUTOSKILL_ERROR_DIR', root);
}

export function deliveryDir(root = workspace()) {
  const selected = selectedFolder('delivery_dir', 'AUTOSKILL_DELIVERY_DIR', root);
  if (selected) return selected;
  const caller = process.env.AUTOSKILL_CALLER_CWD;
  if (!caller || (process.env.AUTOSKILL_HOST || 'generic') === 'generic') return null;
  const folder = canonicalPath(expandHome(caller));
  return folder === canonicalPath(SKILL) || folder === canonicalPath(root) ? null : folder;
}

export function caseSkill(root = workspace()) {
  const original = process.env.AUTOSKILL_CASE_SKILL;
  if (!original) return join(localPath(root), 'case-plans', sessionKey(), 'autoskill-cases');
  const selected = canonicalPath(expandHome(original));
  for (const candidate of isAbsolute(original) ? [original, selected] : [selected]) {
    try {
      return resolveReference(candidate, root);
    } catch (error) {
      if (!(error instanceof UnmappedPathError)) throw error;
    }
  }
  return selected;
}
