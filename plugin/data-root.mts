// The host and portable CLI share one stable default independently of program installation paths.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface WorkspaceSpec {
  workspace?: string;
  env?: NodeJS.ProcessEnv;
}

export const PACKAGE_ROOT: string = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The skill sits in `autoskill/` in the offline package and in `skills/autoskill/` in a source checkout. */
export function findSkillDir(root: string = PACKAGE_ROOT): string {
  const fallback = join(root, 'autoskill');
  const candidates = [fallback, join(root, 'skills', 'autoskill')];
  return candidates.find((dir) => existsSync(join(dir, 'SKILL.md'))) ?? fallback;
}

export const SKILL_DIR: string = findSkillDir();

export function skillAppModuleUrl(modulePath: string, skillDir: string = SKILL_DIR): string {
  return pathToFileURL(join(skillDir, 'app', 'autoskill', modulePath)).href;
}

export function defaultWorkspace(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform | string = process.platform,
  home: string = homedir(),
): string {
  return resolve(env.AUTOSKILL_WORKSPACE || join(platform === 'win32' ? env.USERPROFILE || home : home, 'autoSkill-data'));
}

export function workspaceFor(spec: WorkspaceSpec): string {
  return spec.workspace ?? spec.env?.AUTOSKILL_WORKSPACE ?? defaultWorkspace();
}
