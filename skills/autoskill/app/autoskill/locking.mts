import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canonicalPath, sha256 } from './files.mts';
import { localPath, workspace } from './workspace-paths.mts';
import { tryLock } from './native-locks.mts';

export interface MaintenanceOptions {
  exclusive?: boolean;
}

const heldMaintenance = new Map<string, boolean>();
const heldFiles = new Set<string>();
const pause = new Int32Array(new SharedArrayBuffer(4));
const BUSY = '数据目录正在使用或迁移，当前操作尚未写入；请待活动任务或数据传输完成后重试';

function pathKey(file: string): string {
  const target = canonicalPath(file);
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function assertSynchronous<T>(value: T): T {
  if (
    value
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
  ) {
    throw new TypeError('Work under a synchronous storage lock must return synchronously');
  }
  return value;
}

export function maintenancePath(root: string = workspace()): string {
  return join(homedir(), '.autoskill', 'maintenance', `${sha256(pathKey(root))}.lock`);
}

export function withMaintenance<T>(root: string, callback: () => T, { exclusive = false }: MaintenanceOptions = {}): T {
  const file = maintenancePath(root);
  if (heldMaintenance.has(file)) {
    if (exclusive && !heldMaintenance.get(file)) throw new Error('当前操作仍在访问数据目录，不能同时进行整目录传输');
    return assertSynchronous(callback());
  }
  mkdirSync(dirname(file), { recursive: true });
  const release: (() => void) | null = tryLock(file, exclusive);
  if (!release) throw new Error(BUSY);
  heldMaintenance.set(file, exclusive);
  try {
    return assertSynchronous(callback());
  } finally {
    heldMaintenance.delete(file);
    release();
  }
}

export function lockTimeoutMs(): number {
  const raw = Number.parseInt(process.env.AUTOSKILL_LOCK_TIMEOUT_MS || '', 10);
  return Number.isInteger(raw) && raw > 0 ? raw : 30000;
}

function withFile<T>(file: string, callback: () => T): T {
  const key = pathKey(file);
  if (heldFiles.has(key)) return assertSynchronous(callback());
  mkdirSync(dirname(file), { recursive: true });
  const deadline = Date.now() + lockTimeoutMs();
  let release: (() => void) | null = tryLock(file, true);
  while (!release) {
    if (Date.now() >= deadline) {
      throw new Error('数据目录锁等待超时，请待活动任务完成后重试');
    }
    Atomics.wait(pause, 0, 0, 50);
    release = tryLock(file, true);
  }
  heldFiles.add(key);
  try {
    return assertSynchronous(callback());
  } finally {
    heldFiles.delete(key);
    release();
  }
}

export function withFileLock<T>(file: string, callback: () => T, root: string = workspace()): T {
  const target = canonicalPath(file);
  const related = basename(target) === '.autoskill-plan.lock' ? dirname(target) : root;
  return withMaintenance(root, () => withMaintenance(related, () => withFile(target, callback)));
}

export function namedLockPath(scope: string, key: string, root: string = workspace()): string {
  // json.dumps([scope, key], ensure_ascii=False) spells the separator with one space.
  const identity = `[${JSON.stringify(scope)}, ${JSON.stringify(key)}]`;
  return join(localPath(root), 'locks', `${sha256(identity)}.lock`);
}

export function withNamedLock<T>(scope: string, key: string, callback: () => T, root: string = workspace()): T {
  return withFileLock(namedLockPath(scope, key, root), callback, root);
}

export function withSessionLock<T>(session: string, callback: () => T, root: string = workspace()): T {
  return withNamedLock('session', session, callback, root);
}

export function withProjectLock<T>(projectId: string, callback: () => T, root: string = workspace()): T {
  return withNamedLock('project', projectId, callback, root);
}

