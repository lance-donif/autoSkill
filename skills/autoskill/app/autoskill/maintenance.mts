// Shared data access allows concurrency while whole-directory transfers hold an exclusive gate.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath, sha256 } from './files.mts';
import { assertSynchronous, withMaintenance } from './locking.mts';
import { workspace } from './paths.mts';

const held = new Map<string, boolean>();

function pathKey(file: string): string {
  const target = canonicalPath(file);
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function gatePath(root = workspace()): string {
  return join(homedir(), '.autoskill', 'maintenance', `${sha256(pathKey(root))}.lock`);
}

export function access<T>(rootOrCallback: string | (() => T), callback?: () => T): T {
  if (typeof rootOrCallback === 'function') {
    return withMaintenance(workspace(), rootOrCallback, { exclusive: false }) as T;
  }
  return withMaintenance(rootOrCallback, callback as () => T, { exclusive: false }) as T;
}

export function check(root = workspace()): void {
  access(root, () => { /* touch */ });
}

export function exclusive<T>(rootOrCallback: string | (() => T), callback?: () => T): T {
  const target = typeof rootOrCallback === 'function' ? workspace() : rootOrCallback;
  const fn = (typeof rootOrCallback === 'function' ? rootOrCallback : callback) as () => T;
  const file = gatePath(target);
  if (held.has(file)) {
    if (held.get(file)) return assertSynchronous(fn()) as T;
    throw new Error('当前操作仍在访问数据目录，不能同时进行整目录传输');
  }
  held.set(file, true);
  try {
    return withMaintenance(target, fn, { exclusive: true }) as T;
  } finally {
    held.delete(file);
  }
}

