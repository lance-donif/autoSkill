import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canonicalPath, sha256 } from './files.mjs';
import { localPath, workspace } from './paths.mjs';
import { tryLock } from './native-locks.mjs';

const heldMaintenance = new Map();
const heldFiles = new Set();
const pause = new Int32Array(new SharedArrayBuffer(4));
const BUSY = '数据目录正在使用或迁移，当前操作尚未写入；请待活动任务或数据传输完成后重试';

function pathKey(file) {
  const target = canonicalPath(file);
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function assertSynchronous(value) {
  if (value && typeof value.then === 'function') {
    throw new TypeError('Work under a synchronous storage lock must return synchronously');
  }
  return value;
}

export function maintenancePath(root = workspace()) {
  return join(homedir(), '.autoskill', 'maintenance', `${sha256(pathKey(root))}.lock`);
}

export function withMaintenance(root, callback, { exclusive = false } = {}) {
  const file = maintenancePath(root);
  if (heldMaintenance.has(file)) {
    if (exclusive && !heldMaintenance.get(file)) throw new Error('当前操作仍在访问数据目录，不能同时进行整目录传输');
    return assertSynchronous(callback());
  }
  mkdirSync(dirname(file), { recursive: true });
  const release = tryLock(file, exclusive);
  if (!release) throw new Error(BUSY);
  heldMaintenance.set(file, exclusive);
  try {
    return assertSynchronous(callback());
  } finally {
    heldMaintenance.delete(file);
    release();
  }
}

function lockTimeoutMs() {
  const raw = Number.parseInt(process.env.AUTOSKILL_LOCK_TIMEOUT_MS || '', 10);
  return Number.isInteger(raw) && raw > 0 ? raw : 30000;
}

function withFile(file, callback) {
  const key = pathKey(file);
  if (heldFiles.has(key)) return assertSynchronous(callback());
  mkdirSync(dirname(file), { recursive: true });
  const deadline = Date.now() + lockTimeoutMs();
  let release = tryLock(file, true);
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

export function withFileLock(file, callback, root = workspace()) {
  const target = canonicalPath(file);
  const related = basename(target) === '.autoskill-plan.lock' ? dirname(target) : root;
  return withMaintenance(root, () => withMaintenance(related, () => withFile(target, callback)));
}

export function namedLockPath(scope, key, root = workspace()) {
  // json.dumps([scope, key], ensure_ascii=False) spells the separator with one space.
  const identity = `[${JSON.stringify(scope)}, ${JSON.stringify(key)}]`;
  return join(localPath(root), 'locks', `${sha256(identity)}.lock`);
}

export function withNamedLock(scope, key, callback, root = workspace()) {
  return withFileLock(namedLockPath(scope, key, root), callback, root);
}

export function withSessionLock(session, callback, root = workspace()) {
  return withNamedLock('session', session, callback, root);
}

export function withProjectLock(projectId, callback, root = workspace()) {
  return withNamedLock('project', projectId, callback, root);
}

export const file_lock = withFileLock;
export const named_lock = withNamedLock;
export const session_lock = withSessionLock;
export const project_lock = withProjectLock;
