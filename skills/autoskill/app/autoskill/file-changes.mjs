// File identities used to invalidate evidence that was actually read and hashed.
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import { getNtfsChangeTime } from './win32.mjs';

const observedFileScope = new AsyncLocalStorage();

export function withObservedFile(callback, fn) {
  return observedFileScope.run(callback ?? null, fn);
}

export function observe(file) {
  const callback = observedFileScope.getStore();
  if (typeof callback === 'function') callback(file);
}

export function ntfsChangeTime(file) {
  return getNtfsChangeTime(file);
}

export function fileStamp(file) {
  observe(file);
  const pathText = String(file);
  try {
    const info = statSync(pathText, { bigint: true });
    let change = null;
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

export function reusable(stamp) {
  return Array.isArray(stamp) && stamp.length === 6 && stamp[5] !== null && stamp[5] !== undefined;
}

export const file_stamp = fileStamp;
