// Shared data access allows concurrency while whole-directory transfers hold an exclusive gate.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath, sha256 } from './files.mjs';
import { assertSynchronous, withMaintenance } from './locking.mjs';
import { workspace } from './paths.mjs';

const held = new Map();

function pathKey(file) {
  const target = canonicalPath(file);
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function gatePath(root = workspace()) {
  return join(homedir(), '.autoskill', 'maintenance', `${sha256(pathKey(root))}.lock`);
}

export function access(root, callback) {
  if (typeof root === 'function') {
    return withMaintenance(workspace(), root, { exclusive: false });
  }
  return withMaintenance(root, callback, { exclusive: false });
}

export function check(root = workspace()) {
  return access(root, () => { /* touch */ });
}

export function exclusive(root, callback) {
  const target = typeof root === 'function' ? workspace() : root;
  const fn = typeof root === 'function' ? root : callback;
  const file = gatePath(target);
  if (held.has(file)) {
    if (held.get(file)) return assertSynchronous(fn());
    throw new Error('当前操作仍在访问数据目录，不能同时进行整目录传输');
  }
  held.set(file, true);
  try {
    return withMaintenance(target, fn, { exclusive: true });
  } finally {
    held.delete(file);
  }
}

export const gate_path = gatePath;
