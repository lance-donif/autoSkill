// Reuse verified metric projections until their database or observed files change.
import { AsyncLocalStorage } from 'node:async_hooks';
import { watch } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import * as fileChanges from '../file-changes.mjs';
import * as paths from '../paths.mjs';

const activeCache = new AsyncLocalStorage();
const roots = new Map();
const MAX_KEYS = 512;
const MAX_VERSIONS = 512;
const MAX_RESPONSE_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_TOTAL_BYTES = 32 * 1024 * 1024;

function estimateBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return Infinity;
  }
}

function normKey(file) {
  const abs = normalize(resolve(String(file)));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function lruTouch(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
}

export class ProjectionCache {
  constructor(root) {
    this.root = resolve(String(root));
    this.entries = new Map();
    this.responses = new Map();
    this.responseSizes = new Map();
    this.responseBytes = 0;
    this.versions = new Map();
    this.keys = new Map();
    const normRoot = normKey(this.root);
    this.prefix = normRoot.endsWith('\\') || normRoot.endsWith('/') ? normRoot : `${normRoot}${process.platform === 'win32' ? '\\' : '/'}`;
    this.generation = 0;
    this.usable = false;
    this.watcher = null;
    try {
      this.watcher = watch(this.root, { recursive: true }, (eventType, filename) => {
        this._onFsEvent(eventType, filename);
      });
      this.watcher.unref?.();
      this.watcher.on('error', () => {
        this.close();
      });
      this.usable = true;
    } catch {
      this.usable = false;
    }
  }

  _onFsEvent(eventType, filename) {
    if (!this.usable) return;
    if (!filename) {
      this.generation += 1;
      for (const name of this.versions.keys()) {
        this.versions.set(name, this.generation);
      }
      return;
    }
    const key = normKey(join(this.root, String(filename)));
    const affected = [];
    if (this.versions.has(key)) affected.push(key);
    if (eventType === 'rename') {
      const sep = process.platform === 'win32' ? '\\' : '/';
      const dirPrefix = key.endsWith(sep) ? key : `${key}${sep}`;
      const parentDir = dirname(key);
      if (this.versions.has(parentDir)) affected.push(parentDir);
      for (const name of this.versions.keys()) {
        if (name.startsWith(dirPrefix) || parentDir === dirname(name)) {
          affected.push(name);
        }
      }
    }
    if (affected.length) {
      this.generation += 1;
      for (const name of affected) {
        this.versions.set(name, this.generation);
      }
    }
  }

  close() {
    this.usable = false;
    this.entries.clear();
    this.responses.clear();
    this.responseSizes.clear();
    this.responseBytes = 0;
    this.keys.clear();
    this.versions.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close error.
      }
      this.watcher = null;
    }
  }

  poll() {
    // fs.watch delivers asynchronous notifications via the event loop.
  }

  key(file) {
    const text = String(file);
    if (this.keys.has(text)) {
      const existing = this.keys.get(text);
      lruTouch(this.keys, text, existing);
      return existing;
    }
    const abs = normKey(text);
    const key = abs.startsWith(this.prefix) ? abs : null;
    lruTouch(this.keys, text, key);
    while (this.keys.size > MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    if (key !== null) {
      if (this.versions.has(key)) {
        lruTouch(this.versions, key, this.versions.get(key));
      } else {
        lruTouch(this.versions, key, 0);
        while (this.versions.size > MAX_VERSIONS) {
          const oldest = this.versions.keys().next().value;
          if (oldest === undefined) break;
          this.versions.delete(oldest);
        }
      }
    }
    return key;
  }

  read(key, build, { public: isPublic = false } = {}) {
    if (!this.usable) return build();
    const map = isPublic ? this.responses : this.entries;
    const keyStr = typeof key === 'string' ? key : JSON.stringify(key);
    const entry = map.get(keyStr);
    if (entry) {
      const [cachedVal, deps] = entry;
      let valid = true;
      for (const [name, version] of deps.entries()) {
        if (this.versions.get(name) !== version) {
          valid = false;
          break;
        }
      }
      if (valid) {
        lruTouch(map, keyStr, entry);
        for (const name of deps.keys()) {
          fileChanges.observe(name);
        }
        return isPublic ? structuredClone(cachedVal) : cachedVal;
      }
    }

    const dependencies = new Map();
    let cacheable = true;
    const observe = (file) => {
      const name = this.key(file);
      if (name === null) {
        cacheable = false;
      } else if (!dependencies.has(name)) {
        dependencies.set(name, this.versions.get(name) ?? 0);
      }
    };

    const value = fileChanges.withObservedFile(observe, build);
    if (cacheable && this.usable) {
      let unchanged = true;
      for (const [name, version] of dependencies.entries()) {
        if (this.versions.get(name) !== version) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        if (isPublic) {
          const size = estimateBytes(value);
          const prevSize = this.responseSizes.get(keyStr);
          if (prevSize !== undefined) {
            this.responseBytes -= prevSize;
            this.responseSizes.delete(keyStr);
          }
          if (size <= MAX_RESPONSE_ENTRY_BYTES) {
            lruTouch(map, keyStr, [value, dependencies]);
            this.responseSizes.set(keyStr, size);
            this.responseBytes += size;
            while (map.size > 64 || this.responseBytes > MAX_RESPONSE_TOTAL_BYTES) {
              const oldest = map.keys().next().value;
              if (oldest === undefined) break;
              map.delete(oldest);
              const oldestSize = this.responseSizes.get(oldest) ?? 0;
              this.responseSizes.delete(oldest);
              this.responseBytes = Math.max(0, this.responseBytes - oldestSize);
            }
          } else {
            map.delete(keyStr);
          }
        } else {
          lruTouch(map, keyStr, [value, dependencies]);
          while (map.size > 20_000) {
            const oldest = map.keys().next().value;
            map.delete(oldest);
          }
        }
      }
    }
    return isPublic ? structuredClone(value) : value;
  }
}

export function reading(callback) {
  const current = activeCache.getStore();
  if (current !== undefined) return callback(current);
  const root = String(paths.workspace());
  let cache = roots.get(root);
  if (!cache) {
    try {
      cache = new ProjectionCache(root);
    } catch {
      cache = null;
    }
    if (cache) {
      lruTouch(roots, root, cache);
      while (roots.size > 4) {
        const oldestKey = roots.keys().next().value;
        const previous = roots.get(oldestKey);
        roots.delete(oldestKey);
        previous?.close();
      }
    }
  } else {
    lruTouch(roots, root, cache);
  }
  if (!cache) return callback(null);
  return activeCache.run(cache, () => callback(cache));
}

export function verdict(key, build) {
  const cache = activeCache.getStore();
  return cache ? cache.read(['verdict', ...key], build) : build();
}

export function close(root) {
  const key = String(root);
  const cache = roots.get(key);
  if (cache) {
    roots.delete(key);
    cache.close();
  }
}
