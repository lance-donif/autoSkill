// Reuse verified metric projections until their database or observed files change.
import { AsyncLocalStorage } from 'node:async_hooks';
import { watch } from 'node:fs';
import type { FSWatcher, WatchEventType } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import * as fileChanges from '../file-changes.mts';
import * as paths from '../paths.mts';

type CacheEntry = [unknown, Map<string, number>];

const activeCache = new AsyncLocalStorage<ProjectionCache>();
const roots = new Map<string, ProjectionCache>();
const MAX_KEYS = 512;
const MAX_VERSIONS = 512;
const MAX_RESPONSE_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_TOTAL_BYTES = 32 * 1024 * 1024;

function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return Infinity;
  }
}

function normKey(file: string): string {
  const abs = normalize(resolve(String(file)));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function lruTouch<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
}

export class ProjectionCache {
  root: string;
  entries: Map<string, CacheEntry>;
  responses: Map<string, CacheEntry>;
  responseSizes: Map<string, number>;
  responseBytes: number;
  versions: Map<string, number>;
  keys: Map<string, string | null>;
  prefix: string;
  generation: number;
  usable: boolean;
  watcher: FSWatcher | null;

  constructor(root: string) {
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

  _onFsEvent(eventType: WatchEventType, filename: string | Buffer | null): void {
    if (!this.usable) return;
    if (!filename) {
      this.generation += 1;
      for (const name of this.versions.keys()) {
        this.versions.set(name, this.generation);
      }
      return;
    }
    const key = normKey(join(this.root, String(filename)));
    const affected: string[] = [];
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

  close(): void {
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

  poll(): void {
    // fs.watch delivers asynchronous notifications via the event loop.
  }

  key(file: string): string | null {
    const text = String(file);
    if (this.keys.has(text)) {
      const existing = this.keys.get(text) ?? null;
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
        lruTouch(this.versions, key, this.versions.get(key) ?? 0);
      } else {
        lruTouch(this.versions, key, this.generation);
        while (this.versions.size > MAX_VERSIONS) {
          const oldest = this.versions.keys().next().value;
          if (oldest === undefined) break;
          this.versions.delete(oldest);
        }
      }
    }
    return key;
  }

  read<T>(key: unknown, build: () => T, { public: isPublic = false }: { public?: boolean } = {}): T {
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
        return (isPublic ? structuredClone(cachedVal) : cachedVal) as T;
      }
    }

    const dependencies = new Map<string, number>();
    let cacheable = true;
    const observe = (file: string): void => {
      const name = this.key(file);
      if (name === null) {
        cacheable = false;
      } else if (!dependencies.has(name)) {
        dependencies.set(name, this.versions.get(name) ?? this.generation);
      }
    };

    const value = fileChanges.withObservedFile(observe, build) as T;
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
            if (oldest === undefined) break;
            map.delete(oldest);
          }
        }
      }
    }
    return isPublic ? structuredClone(value) : value;
  }
}

export function reading<T>(callback: (cache: ProjectionCache | null) => T): T {
  const current = activeCache.getStore();
  if (current !== undefined) return callback(current);
  const root = String(paths.workspace());
  let cache: ProjectionCache | null = roots.get(root) ?? null;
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
        if (oldestKey === undefined) break;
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

export function verdict<T>(key: unknown[], build: () => T): T {
  const cache = activeCache.getStore();
  return cache ? cache.read(['verdict', ...key], build) : build();
}

export function close(root: string): void {
  const key = String(root);
  const cache = roots.get(key);
  if (cache) {
    roots.delete(key);
    cache.close();
  }
}
