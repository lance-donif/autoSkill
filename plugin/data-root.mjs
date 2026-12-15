// The host and portable CLI share one stable default independently of program installation paths.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The skill sits in `autoskill/` in the offline package and in `skills/autoskill/` in a source checkout. */
export function findSkillDir(root = PACKAGE_ROOT) {
  const candidates = [join(root, 'autoskill'), join(root, 'skills', 'autoskill')];
  return candidates.find((dir) => existsSync(join(dir, 'SKILL.md'))) ?? candidates[0];
}

export const SKILL_DIR = findSkillDir();

export function skillAppModuleUrl(modulePath, skillDir = SKILL_DIR) {
  return pathToFileURL(join(skillDir, 'app', 'autoskill', modulePath)).href;
}

export function defaultWorkspace(env = process.env, platform = process.platform, home = homedir()) {
  return resolve(env.AUTOSKILL_WORKSPACE || join(platform === 'win32' ? env.USERPROFILE || home : home, 'autoSkill-data'));
}

export function workspaceFor(spec) {
  return spec.workspace ?? spec.env?.AUTOSKILL_WORKSPACE ?? defaultWorkspace();
}
