// Core workspace root and path-resolution primitives shared without cycling through workspace-settings.
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath } from './files.mts';

const workspaceScope = new AsyncLocalStorage<string>();
export const SKILL: string = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]$/, '');
export const APP: string = join(SKILL, 'app');

export function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (sep === '\\' && value.startsWith('~\\'))) return join(homedir(), value.slice(2));
  return value;
}

export function defaultWorkspace(env: NodeJS.ProcessEnv = process.env): string {
  const home = process.platform === 'win32' ? env.USERPROFILE || homedir() : homedir();
  return canonicalPath(join(home, 'autoSkill-data'));
}

export function workspace(): string {
  const scoped = workspaceScope.getStore();
  if (scoped !== undefined) return scoped;
  const configured = process.env.AUTOSKILL_WORKSPACE;
  return configured ? canonicalPath(expandHome(configured)) : defaultWorkspace();
}

export function withWorkspace<T>(root: string, callback: () => T): T {
  return workspaceScope.run(canonicalPath(expandHome(root)), callback);
}

export function workspaceSnapshot<T>(callback: () => T): T {
  return workspaceScope.run(workspace(), callback);
}

export function localPath(root: string = workspace()): string {
  return join(root, '.local');
}
