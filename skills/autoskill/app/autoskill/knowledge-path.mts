// Pure validation helper for project knowledge relative paths (zero internal imports).
import { posix, win32 } from 'node:path';

const RESERVED_WIN = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function isReservedWinName(part: string): boolean {
  const stem = (part.split('.')[0] ?? '').toUpperCase();
  return RESERVED_WIN.has(stem);
}

export function relativePath(name: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  if (typeof name !== 'string' || !name || /[\\:*?"<>|\x00-\x1f]/.test(name)) {
    throw new Error('请提供知识文件的相对路径');
  }
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.endsWith(' ') || p.endsWith('.') || isReservedWinName(p))) {
    throw new Error('知识文件路径无效');
  }
  if (win32.isAbsolute(name)) throw new Error('知识文件路径无效');
  return posix.join(...parts);
}
