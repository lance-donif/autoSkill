// File identities used to invalidate evidence that was actually read and hashed.
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import { getNtfsChangeTime } from './win32.mts';

type FileObserver = (file: string) => void;
const observedFileScope = new AsyncLocalStorage<FileObserver | null>();

export function withObservedFile<T>(callback: FileObserver | null | undefined, fn: () => T): T {
  return observedFileScope.run(callback ?? null, fn);
}

export function observe(file: string): void {
  const callback = observedFileScope.getStore();
  if (typeof callback === 'function') callback(file);
}

export function ntfsChangeTime(file: string) {
  return getNtfsChangeTime(file);
}

export function fileStamp(file: string): [string, string, string, number, string, string | null] | [string, null] {
  observe(file);
  const pathText = String(file);
  try {
    const info = statSync(pathText, { bigint: true });
    let change: string | null = null;
    if (info.ino && info.isFile()) {
      if (process.platform !== 'win32' && info.ctimeNs % 1000n !== 0n) {
        change = info.ctimeNs.toString();
      } else if (process.platform === 'win32') {
        const ntfs = getNtfsChangeTime(pathText);
        if (ntfs !== null) change = ntfs.toString();
      }
    }
    return [
      pathText,
      info.mtimeNs.toString(),
      info.ctimeNs.toString(),
      Number(info.size),
      info.ino.toString(),
      change,
    ];
  } catch {
    return [pathText, null];
  }
}

export function reusable(stamp: unknown): boolean {
  return Array.isArray(stamp) && stamp.length === 6 && stamp[5] !== null && stamp[5] !== undefined;
}

