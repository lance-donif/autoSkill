// Saved login state per project or scoped platform account.
import { textOrEmpty } from './core/text.mts';
import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { write as writeStore } from './core/store.mts';
import { now } from './database.mts';
import { isFile, isRecord, readJsonStrict, shortSha256 } from './files.mts';
import { withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';

export interface SessionScopeOptions {
  platformId?: string;
  platform_id?: string;
  environmentId?: string;
  environment_id?: string;
  accountId?: string;
  account_id?: string;
}

interface SessionData extends Record<string, unknown> {
  ui?: unknown;
  variables?: Record<string, unknown>;
  scope?: {
    platform_id: string;
    environment_id: string;
    account_id: string;
  };
  saved_at?: string;
  sealed?: unknown;
}

function normalizeScopeOptions(options: SessionScopeOptions = {}) {
  return {
    platformId: options.platformId ?? options.platform_id ?? '',
    environmentId: options.environmentId ?? options.environment_id ?? '',
    accountId: options.accountId ?? options.account_id ?? '',
  };
}

export function accountLockKey({ platformId = '', environmentId = '', accountId = '' }: SessionScopeOptions = {}): string {
  const pid = String(platformId || '').trim();
  const aid = String(accountId || '').trim();
  if (pid && aid) {
    const envKey = String(environmentId || '').trim() || 'default';
    return `platform:${pid}:${envKey}:${aid}`;
  }
  return '';
}

function scope(
  projectId: string,
  { platformId = '', environmentId = '', accountId = '' }: SessionScopeOptions = {},
  rootDir: string = workspace(),
): [string, string] {
  const root = join(localPath(rootDir), 'sessions');
  const pid = String(platformId || '').trim();
  const envKey = String(environmentId || '').trim();
  const aid = String(accountId || '').trim();
  if (pid && aid) {
    const key = `platform:${pid}:${envKey || 'default'}:${aid}`;
    const digest = shortSha256(key, 24);
    const folder = join(root, 'platform');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `platform:${digest}`];
  }
  if (aid) {
    const key = `scoped:${projectId}:${envKey || 'default'}:${aid}`;
    const digest = shortSha256(key, 24);
    const folder = join(root, 'scoped');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `scoped:${digest}`];
  }
  if (envKey) {
    const key = `env:${projectId}:${envKey}`;
    const digest = shortSha256(key, 24);
    const folder = join(root, 'scoped');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `env:${digest}`];
  }
  mkdirSync(root, { recursive: true });
  return [join(root, `${projectId}.json`), projectId];
}

export function load(projectId: string, options: SessionScopeOptions = {}, rootDir: string = workspace()): SessionData {
  const opts = normalizeScopeOptions(options);
  const [file, lockKey] = scope(projectId, opts, rootDir);
  return withNamedLock('session', lockKey, (): SessionData => {
    if (!isFile(file)) return {};
    try {
      const data = readJsonStrict(file);
      if (!isRecord(data)) return {};
      return Object.hasOwn(data, 'sealed') ? {} : (data as SessionData);
    } catch {
      return {};
    }
  }, rootDir);
}

export function save(
  projectId: string,
  ui: unknown = null,
  variables: Record<string, unknown> | null = null,
  options: SessionScopeOptions = {},
  rootDir: string = workspace(),
): void {
  const opts = normalizeScopeOptions(options);
  const [file, lockKey] = scope(projectId, opts, rootDir);
  withNamedLock('session', lockKey, () => {
    let current: SessionData = {};
    if (isFile(file)) {
      try {
        const raw = readJsonStrict(file);
        if (isRecord(raw) && !Object.hasOwn(raw, 'sealed')) {
          current = raw as SessionData;
        }
      } catch {
        current = {};
      }
    }
    if (ui !== null && ui !== undefined) current.ui = ui;
    if (variables !== null && variables !== undefined) {
      current.variables = { ...(isRecord(current.variables) ? current.variables : {}), ...variables };
    }
    if (opts.platformId || opts.accountId || opts.environmentId) {
      current.scope = {
        platform_id: String(opts.platformId || ''),
        environment_id: String(opts.environmentId || ''),
        account_id: String(opts.accountId || ''),
      };
    }
    current.saved_at = now();
    writeStore(file, current);
  }, rootDir);
}

export function clear(projectId: string, options: SessionScopeOptions = {}, rootDir: string = workspace()): boolean {
  const opts = normalizeScopeOptions(options);
  const [file, lockKey] = scope(projectId, opts, rootDir);
  return withNamedLock('session', lockKey, () => {
    const existed = isFile(file);
    try { unlinkSync(file); } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    return existed;
  }, rootDir);
}

export function summary(projectId: string, options: SessionScopeOptions = {}, rootDir: string = workspace()) {
  const current = load(projectId, options, rootDir);
  return {
    saved: Boolean(Object.keys(current).length),
    saved_at: current.saved_at ?? null,
    browser: Boolean(current.ui),
    variables: Object.keys(isRecord(current.variables) ? current.variables : {}).sort(),
  };
}

function mirrorCookies(cloned: Record<string, unknown>, targetHost: string, isHttp: boolean): void {
  const cookies = cloned.cookies;
  if (!Array.isArray(cookies)) return;
  const targetLower = targetHost.toLowerCase();
  const isSecurePrefixed = (name: unknown) => /^__(?:Secure|Host)-/i.test(textOrEmpty(name));
  if (isHttp) {
    for (const cookie of cookies) {
      if (!isRecord(cookie)) continue;
      const host = textOrEmpty(cookie.domain).replace(/^\.+/, '').toLowerCase();
      if (host === targetLower && cookie.secure && !isSecurePrefixed(cookie.name)) {
        cookie.secure = false;
        if (textOrEmpty(cookie.sameSite).toLowerCase() === 'none') {
          cookie.sameSite = 'Lax';
        }
      }
    }
  }
  const existingNames = new Set(
    cookies
      .filter((c): c is Record<string, unknown> => isRecord(c) && textOrEmpty(c.domain).replace(/^\.+/, '').toLowerCase() === targetLower)
      .map((c) => c.name),
  );
  for (const cookie of Array.from(cookies)) {
    if (!isRecord(cookie)) continue;
    const name = cookie.name;
    if (!name || existingNames.has(name)) continue;
    const mirrored = structuredClone(cookie);
    Reflect.deleteProperty(mirrored, 'url');
    mirrored.domain = targetHost;
    mirrored.path = '/';
    if (isHttp && !isSecurePrefixed(name)) {
      mirrored.secure = false;
      if (textOrEmpty(mirrored.sameSite).toLowerCase() === 'none') {
        mirrored.sameSite = 'Lax';
      }
    }
    cookies.push(mirrored);
    existingNames.add(name);
  }
}

function mirrorLocalStorage(cloned: Record<string, unknown>, targetOrigin: string): void {
  if (!Array.isArray(cloned.origins)) cloned.origins = [];
  const origins = cloned.origins as unknown[];
  const mergedLocal: Record<string, string> = {};
  let targetEntry: Record<string, unknown> | null = null;
  for (const entry of origins) {
    if (!isRecord(entry)) continue;
    if (entry.origin === targetOrigin) {
      targetEntry = entry;
      continue;
    }
    const items = Array.isArray(entry.localStorage) ? entry.localStorage : [];
    for (const item of items) {
      if (isRecord(item) && typeof item.name === 'string' && !Object.hasOwn(mergedLocal, item.name)) {
        mergedLocal[item.name] = textOrEmpty(item.value);
      }
    }
  }
  if (!targetEntry) {
    if (Object.keys(mergedLocal).length) {
      origins.push({
        origin: targetOrigin,
        localStorage: Object.entries(mergedLocal).map(([name, value]) => ({ name, value })),
      });
    }
    return;
  }
  if (!Array.isArray(targetEntry.localStorage)) targetEntry.localStorage = [];
  const targetStorage = targetEntry.localStorage as unknown[];
  const existingKeys = new Set(targetStorage.filter(isRecord).map((item) => item.name));
  for (const [k, v] of Object.entries(mergedLocal)) {
    if (!existingKeys.has(k)) targetStorage.push({ name: k, value: v });
  }
}

function mirrorSessionStorage(cloned: Record<string, unknown>, targetOrigin: string, sessionStorage: unknown): void {
  const rawSs = cloned._session_storage;
  const existingTargetSs = isRecord(rawSs) && isRecord(rawSs[targetOrigin]) ? rawSs[targetOrigin] : null;
  const targetSs: Record<string, string> = existingTargetSs
    ? Object.fromEntries(Object.entries(existingTargetSs).map(([k, v]) => [String(k), String(v)]))
    : {};
  if (isRecord(rawSs)) {
    for (const [originKey, entries] of Object.entries(rawSs)) {
      if (originKey === targetOrigin || !isRecord(entries)) continue;
      for (const [k, v] of Object.entries(entries)) {
        if (!Object.hasOwn(targetSs, k)) targetSs[k] = String(v);
      }
    }
  }
  if (isRecord(sessionStorage)) {
    for (const [k, v] of Object.entries(sessionStorage)) {
      targetSs[k] = String(v);
    }
  }
  if (Object.keys(targetSs).length) {
    const store = isRecord(cloned._session_storage) ? cloned._session_storage : {};
    store[targetOrigin] = targetSs;
    cloned._session_storage = store;
  }
}

export function cloneStateForOrigin(
  state: unknown,
  targetUrl: unknown,
  { sessionStorage = null }: { sessionStorage?: Record<string, unknown> | null } = {},
): Record<string, unknown> {
  const cloned = isRecord(state) ? structuredClone(state) : {};
  let parsed: URL;
  try {
    parsed = new URL(textOrEmpty(targetUrl).trim());
  } catch {
    return cloned;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host || !parsed.hostname) {
    return cloned;
  }
  const targetOrigin = `${parsed.protocol}//${parsed.host}`;
  mirrorCookies(cloned, parsed.hostname, parsed.protocol === 'http:');
  mirrorLocalStorage(cloned, targetOrigin);
  mirrorSessionStorage(cloned, targetOrigin, sessionStorage);
  return cloned;
}

export const account_lock_key = accountLockKey;
