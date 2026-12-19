// Windows ABI bindings initialized lazily on Windows hosts via koffi.
import { resolve } from 'node:path';
import koffi from 'koffi';

export const isWindows = process.platform === 'win32';
export const POINTER_SIZE = koffi.sizeof('void *');
export const INVALID_HANDLE_VALUE = (1n << BigInt(POINTER_SIZE * 8)) - 1n;

const Overlapped = isWindows ? koffi.struct('Overlapped', {
  Internal: 'uintptr_t',
  InternalHigh: 'uintptr_t',
  Offset: 'uint32_t',
  OffsetHigh: 'uint32_t',
  hEvent: 'void *',
}) : null;

export const FileBasicInfo = isWindows ? koffi.struct('FileBasicInfo', {
  creation: 'int64_t',
  access: 'int64_t',
  write: 'int64_t',
  change: 'int64_t',
  attributes: 'uint32_t',
}) : null;

export const BasicLimits = isWindows ? koffi.struct('BasicLimits', {
  process_time: 'int64_t',
  job_time: 'int64_t',
  flags: 'uint32_t',
  minimum_working_set: 'uintptr_t',
  maximum_working_set: 'uintptr_t',
  active_processes: 'uint32_t',
  affinity: 'uintptr_t',
  priority: 'uint32_t',
  scheduling: 'uint32_t',
}) : null;

export const ExtendedLimits = isWindows && BasicLimits ? koffi.struct('ExtendedLimits', {
  basic: BasicLimits,
  io: koffi.array('uint64_t', 6),
  process_memory: 'uintptr_t',
  job_memory: 'uintptr_t',
  peak_process: 'uintptr_t',
  peak_job: 'uintptr_t',
}) : null;

const FileTime = isWindows ? koffi.struct('FileTime', {
  dwLowDateTime: 'uint32_t',
  dwHighDateTime: 'uint32_t',
}) : null;

const kernelDll = isWindows ? koffi.load('kernel32.dll') : null;
const advapiDll = isWindows ? koffi.load('advapi32.dll') : null;

export const kernel = kernelDll ? {
  GetLastError: kernelDll.func('uint32_t __stdcall GetLastError()'),
  LockFileEx: kernelDll.func('bool __stdcall LockFileEx(void *handle, uint32_t flags, uint32_t reserved, uint32_t lengthLow, uint32_t lengthHigh, Overlapped *overlapped)'),
  UnlockFileEx: kernelDll.func('bool __stdcall UnlockFileEx(void *handle, uint32_t reserved, uint32_t lengthLow, uint32_t lengthHigh, Overlapped *overlapped)'),
  CreateFileW: kernelDll.func('void * __stdcall CreateFileW(const str16 path, uint32_t access, uint32_t share, void *security, uint32_t creation, uint32_t flags, void *templateHandle)'),
  GetFileInformationByHandleEx: kernelDll.func('bool __stdcall GetFileInformationByHandleEx(void *handle, int infoClass, void *info, uint32_t size)'),
  GetVolumeInformationByHandleW: kernelDll.func('bool __stdcall GetVolumeInformationByHandleW(void *handle, void *volName, uint32_t volSize, uint32_t *serial, uint32_t *maxComp, uint32_t *flags, void *fsName, uint32_t fsSize)'),
  CloseHandle: kernelDll.func('bool __stdcall CloseHandle(void *handle)'),
  GetStdHandle: kernelDll.func('void * __stdcall GetStdHandle(int32_t stdHandle)'),
  PeekNamedPipe: kernelDll.func('bool __stdcall PeekNamedPipe(void *pipe, void *buffer, uint32_t size, uint32_t *read, uint32_t *avail, uint32_t *left)'),
  OpenProcess: kernelDll.func('void * __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
  GetExitCodeProcess: kernelDll.func('bool __stdcall GetExitCodeProcess(void *handle, uint32_t *exitCode)'),
  GetProcessTimes: kernelDll.func('bool __stdcall GetProcessTimes(void *handle, FileTime *created, FileTime *exited, FileTime *kernelTime, FileTime *userTime)'),
  CreateJobObjectW: kernelDll.func('void * __stdcall CreateJobObjectW(void *security, const str16 name)'),
  SetInformationJobObject: kernelDll.func('bool __stdcall SetInformationJobObject(void *job, int infoClass, void *info, uint32_t size)'),
  AssignProcessToJobObject: kernelDll.func('bool __stdcall AssignProcessToJobObject(void *job, void *process)'),
} : null;

export const security = advapiDll ? {
  GetFileSecurityW: advapiDll.func('bool __stdcall GetFileSecurityW(const str16 path, uint32_t info, void *descriptor, uint32_t length, uint32_t *needed)'),
  GetSecurityDescriptorControl: advapiDll.func('bool __stdcall GetSecurityDescriptorControl(void *descriptor, uint16_t *control, uint32_t *revision)'),
  SetFileSecurityW: advapiDll.func('bool __stdcall SetFileSecurityW(const str16 path, uint32_t info, void *descriptor)'),
} : null;

export type Win32Error = Error & {
  win32Code: number;
  winerror: number;
  code?: string;
};

export function isValidHandle(handle: unknown): boolean {
  if (!handle) return false;
  return koffi.address(handle) !== INVALID_HANDLE_VALUE && koffi.address(handle) !== 0n;
}

export function winError(message: string, code: number = kernel?.GetLastError?.() ?? 0): Win32Error {
  const err = new Error(`${message}（Windows ${code}）`) as Win32Error;
  err.win32Code = code;
  err.winerror = code;
  if (code === 5) err.code = 'EACCES';
  else if (code === 32 || code === 33) err.code = 'EBUSY';
  return err;
}

export function toWin32LongPath(file: string | URL): string {
  const abs = resolve(String(file));
  if (abs.startsWith('\\\\?\\')) return abs;
  if (abs.startsWith('\\\\')) return `\\\\?\\UNC\\${abs.slice(2)}`;
  return `\\\\?\\${abs}`;
}

export function getNtfsChangeTime(filePath: string): bigint | null {
  if (!isWindows || !kernel || !FileBasicInfo) return null;
  // FILE_READ_ATTRIBUTES (0x80), share read|write|delete (7), OPEN_EXISTING (3).
  const handle = kernel.CreateFileW(toWin32LongPath(filePath), 0x80, 7, null, 3, 0, null);
  if (!isValidHandle(handle)) return null;
  try {
    const fsBuf = Buffer.alloc(64); // 32 UTF-16 code units
    if (!kernel.GetVolumeInformationByHandleW(handle, null, 0, null, null, null, fsBuf, 32)) return null;
    const fsName = fsBuf.toString('utf16le').replace(/\0.*$/, '').toUpperCase();
    if (fsName !== 'NTFS') return null;
    const info = Buffer.alloc(koffi.sizeof(FileBasicInfo));
    if (!kernel.GetFileInformationByHandleEx(handle, 0, info, info.length)) return null;
    const decoded = koffi.decode(info, FileBasicInfo) as { change: bigint | number };
    const change = BigInt(decoded.change);
    return change > 0n ? change : null;
  } finally {
    kernel.CloseHandle(handle);
  }
}

export function copyWindowsDacl(sourcePath: string, targetPath: string): void {
  if (!isWindows || !kernel || !security) return;
  const DACL_SECURITY_INFORMATION = 0x4;
  const srcLong = toWin32LongPath(sourcePath);
  const dstLong = toWin32LongPath(targetPath);
  const neededBuf = Buffer.alloc(4);
  security.GetFileSecurityW(srcLong, DACL_SECURITY_INFORMATION, null, 0, neededBuf);
  const needed = neededBuf.readUInt32LE(0);
  if (!needed) {
    const code = kernel.GetLastError();
    if (code === 1 || code === 50) return; // Volume does not support ACLs.
    throw winError('读取文件安全描述符', code);
  }
  const descriptor = Buffer.alloc(needed);
  if (!security.GetFileSecurityW(srcLong, DACL_SECURITY_INFORMATION, descriptor, descriptor.length, neededBuf)) {
    throw winError('获取文件安全描述符', kernel.GetLastError());
  }
  const controlBuf = Buffer.alloc(4);
  const revisionBuf = Buffer.alloc(4);
  if (!security.GetSecurityDescriptorControl(descriptor, controlBuf, revisionBuf)) {
    throw winError('读取安全描述符控制位', kernel.GetLastError());
  }
  const control = controlBuf.readUInt16LE(0);
  const SE_DACL_PROTECTED = 0x1000;
  const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
  const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
  const inherited = (control & SE_DACL_PROTECTED) ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION;
  if (!security.SetFileSecurityW(dstLong, (DACL_SECURITY_INFORMATION | inherited) >>> 0, descriptor)) {
    const code = kernel.GetLastError();
    if (code !== 1 && code !== 50) throw winError('设置文件安全描述符', code);
  }
}

export function createKillOnCloseJob(name: string | null = null): unknown {
  if (!isWindows || !kernel || !ExtendedLimits) return null;
  const job = kernel.CreateJobObjectW(null, name);
  if (!isValidHandle(job)) throw winError('创建 Windows Job 对象', kernel.GetLastError());
  const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
  const JobObjectExtendedLimitInformation = 9;
  const limits = Buffer.alloc(koffi.sizeof(ExtendedLimits));
  koffi.encode(limits, ExtendedLimits, {
    basic: {
      process_time: 0n,
      job_time: 0n,
      flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      minimum_working_set: 0n,
      maximum_working_set: 0n,
      active_processes: 0,
      affinity: 0n,
      priority: 0,
      scheduling: 0,
    },
    io: [0n, 0n, 0n, 0n, 0n, 0n],
    process_memory: 0n,
    job_memory: 0n,
    peak_process: 0n,
    peak_job: 0n,
  });
  if (!kernel.SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, limits.length)) {
    const err = winError('配置 Windows Job 对象', kernel.GetLastError());
    kernel.CloseHandle(job);
    throw err;
  }
  return job;
}

export function assignPidToJob(job: unknown, pid: number): boolean {
  if (!isWindows || !kernel || !isValidHandle(job)) return false;
  const PROCESS_SET_QUOTA = 0x0100;
  const PROCESS_TERMINATE = 0x0001;
  const proc = kernel.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
  if (!isValidHandle(proc)) return false;
  try {
    return Boolean(kernel.AssignProcessToJobObject(job, proc));
  } finally {
    kernel.CloseHandle(proc);
  }
}

export function closeHandle(handle: unknown): boolean {
  if (isWindows && kernel && isValidHandle(handle)) {
    return Boolean(kernel.CloseHandle(handle));
  }
  return false;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isWindows || !kernel) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EPERM');
    }
  }
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const STILL_ACTIVE = 259;
  const handle = kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!isValidHandle(handle)) {
    const code = kernel.GetLastError();
    return code === 5; // ERROR_ACCESS_DENIED means process exists
  }
  try {
    const exitCodeBuf = Buffer.alloc(4);
    if (!kernel.GetExitCodeProcess(handle, exitCodeBuf)) return false;
    return exitCodeBuf.readUInt32LE(0) === STILL_ACTIVE;
  } finally {
    kernel.CloseHandle(handle);
  }
}

export function checkStdinPipeAlive(): boolean {
  if (!isWindows || !kernel) return true;
  const STD_INPUT_HANDLE = -10;
  const handle = kernel.GetStdHandle(STD_INPUT_HANDLE);
  if (!isValidHandle(handle)) return false;
  const read = Buffer.alloc(4);
  const avail = Buffer.alloc(4);
  const left = Buffer.alloc(4);
  if (kernel.PeekNamedPipe(handle, null, 0, read, avail, left)) return true;
  const code = kernel.GetLastError();
  // ERROR_BROKEN_PIPE (109) or ERROR_PIPE_NOT_CONNECTED (233) indicates closed parent pipe.
  return code !== 109 && code !== 233 && code !== 6;
}
