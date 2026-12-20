// Share the existing lock files with earlier releases. OS handles release locks on process exit.
import { closeSync, openSync } from 'node:fs';
import koffi from 'koffi';
import { toWin32LongPath } from './win32.mts';

type NativeFn = (...args: unknown[]) => unknown;
interface NativeLib {
  func(signature: string): NativeFn;
}

const windows = process.platform === 'win32';
const systemLibrary: Partial<Record<NodeJS.Platform, string>> = {
  win32: 'kernel32.dll',
  linux: 'libc.so.6',
  darwin: 'libSystem.B.dylib',
};
const system = koffi.load(systemLibrary[process.platform] ?? 'libc.so') as NativeLib;
const flock = windows ? null : system.func('int flock(int fd, int operation)');
const createFile = windows ? system.func('void * __stdcall CreateFileW(const str16 path, uint32_t access, uint32_t share, void *security, uint32_t creation, uint32_t flags, void *templateHandle)') : null;
const lockFile = windows ? system.func('bool __stdcall LockFileEx(void *handle, uint32_t flags, uint32_t reserved, uint32_t lengthLow, uint32_t lengthHigh, void *overlapped)') : null;
const closeHandle = windows ? system.func('bool __stdcall CloseHandle(void *handle)') : null;
const lastError = windows ? system.func('uint32_t __stdcall GetLastError()') : null;
const invalidHandle = (1n << BigInt(koffi.sizeof('void *') * 8)) - 1n;

function winFailure(operation: string, code: unknown): Error & { win32Code: unknown } {
  return Object.assign(new Error(`${operation} 失败（Windows ${String(code)}）`), { win32Code: code });
}

function windowsLock(file: string, exclusive: boolean): (() => void) | null {
  const access = 0xC0000000; // GENERIC_READ | GENERIC_WRITE
  const share = 3; // FILE_SHARE_READ | FILE_SHARE_WRITE
  const handle = createFile!(toWin32LongPath(file), access, share, null, 4, 0x80, null);
  if (BigInt(koffi.address(handle)) === invalidHandle) throw winFailure('打开锁文件', lastError!());
  // OVERLAPPED is zero-filled with the start at byte zero, as in the existing runtime.
  const overlapped = Buffer.alloc(koffi.sizeof('void *') === 8 ? 32 : 20);
  if (lockFile!(handle, exclusive ? 3 : 1, 0, 1, 0, overlapped)) return () => { closeHandle!(handle); };
  const error = lastError!();
  closeHandle!(handle);
  if (error === 33) return null; // ERROR_LOCK_VIOLATION
  throw winFailure('获取文件锁', error);
}

function linuxLock(file: string, exclusive: boolean): (() => void) | null {
  const fd = openSync(file, 'a+', 0o600);
  const op = exclusive ? 6 : 5;
  while (true) {
    if (flock!(fd, op) === 0) return () => closeSync(fd);
    const error = koffi.errno();
    if (error === 4) continue; // EINTR
    closeSync(fd);
    if (error === 11 || error === 35) return null; // EAGAIN / EWOULDBLOCK (Linux / Darwin)
    throw Object.assign(new Error(`获得文件锁失败（errno ${error}）`), { errno: error });
  }
}

export function tryLock(file: string, exclusive: boolean): (() => void) | null {
  return windows ? windowsLock(file, exclusive) : linuxLock(file, exclusive);
}

const openProcess = windows ? system.func('void * __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)') : null;
const getTimes = windows ? system.func('bool __stdcall GetProcessTimes(void *handle, void *created, void *exited, void *kernelTime, void *userTime)') : null;

export function windowsProcessBirth(pid: number): string | null {
  const handle = openProcess!(0x1000, false, pid);
  if (!handle) return null;
  const times = Array.from({ length: 4 }, () => Buffer.alloc(8));
  try {
    const created = times[0];
    return getTimes!(handle, ...times) && created ? `windows:${created.readBigUInt64LE()}` : null;
  } finally {
    closeHandle!(handle);
  }
}
