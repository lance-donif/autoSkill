import { resolve } from 'node:path';

/**
 * Return true when `target` resolves to `root` itself or a descendant inside `root`.
 */
export function isInside(root: string, target: string): boolean {
  const base = resolve(root);
  const full = resolve(target);
  return (
    full === base ||
    full.startsWith(base + (process.platform === 'win32' ? '\\' : '/')) ||
    full.startsWith(base + '/')
  );
}
