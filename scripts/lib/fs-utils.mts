import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Read and parse a UTF-8 JSON file.
 */
export function readJson<T = unknown>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

/**
 * Write a JSON value as UTF-8 with trailing newline (default 2-space indent).
 */
export function writeJson(filePath: string, data: unknown, { indent = 2 }: { indent?: number } = {}): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const body = indent === 0 ? JSON.stringify(data) : JSON.stringify(data, null, indent);
  writeFileSync(filePath, `${body}\n`, 'utf8');
}

/**
 * Run `fn(dir)` with a temporary directory created under `baseDir` (default `os.tmpdir()`)
 * and remove it afterward even if `fn` throws.
 */
export function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => T,
  { baseDir = tmpdir() }: { baseDir?: string } = {},
): T {
  const dir = mkdtempSync(join(baseDir, prefix));
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      return result.then(
        (val) => { cleanup(); return val; },
        (err: unknown) => {
          try { cleanup(); } catch { /* preserve original error */ }
          throw err;
        },
      ) as T;
    }
    cleanup();
    return result;
  } catch (err: unknown) {
    try { cleanup(); } catch { /* preserve original error */ }
    throw err;
  }
}

export interface WalkFilesOptions {
  skipDirs?: Iterable<string> | null;
  filter?: ((fullPath: string) => boolean) | null;
  ignoreMissing?: boolean;
}

/**
 * Recursively list regular files under `dir`.
 * Options:
 *  - `skipDirs`: Set or iterable of directory names to skip.
 *  - `filter`: predicate `(fullPath) => boolean` to include files.
 *  - `ignoreMissing`: when true (default), return `[]` if `dir` does not exist.
 */
export function walkFiles(
  dir: string,
  { skipDirs = null, filter = null, ignoreMissing = true }: WalkFilesOptions = {},
): string[] {
  if (ignoreMissing && !existsSync(dir)) return [];
  const skipSet = skipDirs ? (skipDirs instanceof Set ? skipDirs : new Set(skipDirs)) : null;
  const results: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (skipSet && skipSet.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (!filter || filter(full))) {
        results.push(full);
      }
    }
  };
  walk(dir);
  return results.sort();
}
