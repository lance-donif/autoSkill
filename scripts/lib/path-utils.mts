import { isAbsolute, relative, resolve } from 'node:path';

/**
 * Return true when `target` resolves to `root` itself or a descendant inside `root`.
 */
export function isInside(root: string, target: string): boolean {
  const base = resolve(root);
  const full = resolve(target);
  const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const normFull = process.platform === 'win32' ? full.toLowerCase() : full;
  const rel = relative(normBase, normFull);
  return rel === '' || (rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel));
}
