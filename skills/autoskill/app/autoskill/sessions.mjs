// Saved login state per project or scoped platform account.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { write as writeStore } from './core/store.mjs';
import { now } from './database.mjs';
import { isFile, isRecord } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';

export function accountLockKey({ platformId = '', environmentId = '', accountId = '' } = {}) {
  const pid = String(platformId || '').trim();
  const aid = String(accountId || '').trim();
  if (pid && aid) {
    const envKey = String(environmentId || '').trim() || 'default';
    return `platform:${pid}:${envKey}:${aid}`;
  }
  return '';
}

function scope(projectId, { platformId = '', environmentId = '', accountId = '' } = {}, rootDir = workspace()) {
  const root = join(localPath(rootDir), 'sessions');
  const pid = String(platformId || '').trim();
  const envKey = String(environmentId || '').trim();
  const aid = String(accountId || '').trim();
  if (pid && aid) {
    const key = `platform:${pid}:${envKey || 'default'}:${aid}`;
    const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
    const folder = join(root, 'platform');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `platform:${digest}`];
  }
  if (aid) {
    const key = `scoped:${projectId}:${envKey || 'default'}:${aid}`;
    const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
    const folder = join(root, 'scoped');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `scoped:${digest}`];
  }
  if (envKey) {
    const key = `env:${projectId}:${envKey}`;
    const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
    const folder = join(root, 'scoped');
    mkdirSync(folder, { recursive: true });
    return [join(folder, `${digest}.json`), `env:${digest}`];
  }
  mkdirSync(root, { recursive: true });
  return [join(root, `${projectId}.json`), projectId];
}

export function load(projectId, options = {}, rootDir = workspace()) {
  const opts = {
    platformId: options.platformId ?? options.platform_id ?? '',
    environmentId: options.environmentId ?? options.environment_id ?? '',
    accountId: options.accountId ?? options.account_id ?? '',
  };
  const [file, lockKey] = scope(projectId, opts, rootDir);
  return withNamedLock('session', lockKey, () => {
    if (!isFile(file)) return {};
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      return Object.hasOwn(data, 'sealed') ? {} : data;
    } catch {
      return {};
    }
  }, rootDir);
}

export function save(projectId, ui = null, variables = null, options = {}, rootDir = workspace()) {
  const opts = {
    platformId: options.platformId ?? options.platform_id ?? '',
    environmentId: options.environmentId ?? options.environment_id ?? '',
    accountId: options.accountId ?? options.account_id ?? '',
  };
  const [file, lockKey] = scope(projectId, opts, rootDir);
  withNamedLock('session', lockKey, () => {
    let current = {};
    if (isFile(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        current = Object.hasOwn(raw, 'sealed') ? {} : raw;
      } catch {
        current = {};
      }
    }
    if (ui !== null && ui !== undefined) current.ui = ui;
    if (variables !== null && variables !== undefined) {
      current.variables = { ...(current.variables ?? {}), ...variables };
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

export function clear(projectId, options = {}, rootDir = workspace()) {
  const opts = {
    platformId: options.platformId ?? options.platform_id ?? '',
    environmentId: options.environmentId ?? options.environment_id ?? '',
    accountId: options.accountId ?? options.account_id ?? '',
  };
  const [file, lockKey] = scope(projectId, opts, rootDir);
  return withNamedLock('session', lockKey, () => {
    const existed = isFile(file);
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return existed;
  }, rootDir);
}

export function summary(projectId, options = {}, rootDir = workspace()) {
  const current = load(projectId, options, rootDir);
  return {
    saved: Boolean(Object.keys(current).length),
    saved_at: current.saved_at ?? null,
    browser: Boolean(current.ui),
    variables: Object.keys(current.variables ?? {}).sort(),
  };
}

function mirrorCookies(cloned, targetHost, isHttp) {
  const cookies = cloned.cookies;
  if (!Array.isArray(cookies)) return;
  const targetLower = targetHost.toLowerCase();
  const isSecurePrefixed = (name) => /^__(?:Secure|Host)-/i.test(String(name ?? ''));
  if (isHttp) {
    for (const cookie of cookies) {
      if (!isRecord(cookie)) continue;
      const host = String(cookie.domain ?? '').replace(/^\.+/, '').toLowerCase();
      if (host === targetLower && cookie.secure && !isSecurePrefixed(cookie.name)) {
        cookie.secure = false;
        if (String(cookie.sameSite ?? '').toLowerCase() === 'none') {
          cookie.sameSite = 'Lax';
        }
      }
    }
  }
  const existingNames = new Set(
    cookies
      .filter((c) => isRecord(c) && String(c.domain ?? '').replace(/^\.+/, '').toLowerCase() === targetLower)
      .map((c) => c.name),
  );
  for (const cookie of [...cookies]) {
    if (!isRecord(cookie)) continue;
    const name = cookie.name;
    if (!name || existingNames.has(name)) continue;
    const mirrored = structuredClone(cookie);
    Reflect.deleteProperty(mirrored, 'url');
    mirrored.domain = targetHost;
    mirrored.path = '/';
    if (isHttp && !isSecurePrefixed(name)) {
      mirrored.secure = false;
      if (String(mirrored.sameSite ?? '').toLowerCase() === 'none') {
        mirrored.sameSite = 'Lax';
      }
    }
    cookies.push(mirrored);
    existingNames.add(name);
  }
}

function mirrorLocalStorage(cloned, targetOrigin) {
  if (!Array.isArray(cloned.origins)) cloned.origins = [];
  const origins = cloned.origins;
  const mergedLocal = {};
  let targetEntry = null;
  for (const entry of origins) {
    if (!isRecord(entry)) continue;
    if (entry.origin === targetOrigin) {
      targetEntry = entry;
      continue;
    }
    for (const item of entry.localStorage ?? []) {
      if (isRecord(item) && typeof item.name === 'string' && !Object.hasOwn(mergedLocal, item.name)) {
        mergedLocal[item.name] = String(item.value ?? '');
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
  const existingKeys = new Set(targetEntry.localStorage.filter(isRecord).map((item) => item.name));
  for (const [k, v] of Object.entries(mergedLocal)) {
    if (!existingKeys.has(k)) targetEntry.localStorage.push({ name: k, value: v });
  }
}

function mirrorSessionStorage(cloned, targetOrigin, sessionStorage) {
  const rawSs = cloned._session_storage;
  const existingTargetSs = isRecord(rawSs) && isRecord(rawSs[targetOrigin]) ? rawSs[targetOrigin] : null;
  const targetSs = existingTargetSs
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
    if (!isRecord(cloned._session_storage)) cloned._session_storage = {};
    cloned._session_storage[targetOrigin] = targetSs;
  }
}

export function cloneStateForOrigin(state, targetUrl, { sessionStorage = null } = {}) {
  const cloned = isRecord(state) ? structuredClone(state) : {};
  let parsed;
  try {
    parsed = new URL(String(targetUrl ?? '').trim());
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
export const clone_state_for_origin = cloneStateForOrigin;
